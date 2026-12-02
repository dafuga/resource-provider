import { API, Asset, Name, NameType } from '@wharfkit/antelope';

import { AccountRequiredResources } from './actions/powerup';
import { getClient } from './client';
import { getAccountRequiredResources } from './resources';

import { ManagedAccount } from '$lib/db/models/manager/account';
import { managerLog } from '$lib/logger';
import { ANTELOPE_SYSTEM_CONTRACT, MANAGER_RENEW_BEFORE_EXPIRY_MINUTES } from 'src/config';

export interface PowerupOrder {
	owner: string;
	cpu_weight: number | string;
	net_weight: number | string;
	expires: string;
}

export async function getPowerupOrders(account: NameType): Promise<PowerupOrder[]> {
	const owner = String(Name.from(account));
	const result = (await getClient().v1.chain.get_table_rows({
		code: ANTELOPE_SYSTEM_CONTRACT,
		scope: '0',
		table: 'powup.order',
		index_position: 'secondary',
		key_type: 'name',
		lower_bound: Name.from(owner),
		upper_bound: Name.from(owner),
		limit: 1000
	})) as API.v1.GetTableRowsResponse;
	return (result.rows as PowerupOrder[]).filter((row) => row.owner === owner);
}

function parseExpiry(order: PowerupOrder): number {
	return Date.parse(order.expires.endsWith('Z') ? order.expires : `${order.expires}Z`);
}

function parseWeightUnits(raw: unknown): number {
	if (raw === undefined || raw === null) return 0;
	if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0;
	if (typeof raw === 'object' && 'units' in raw) {
		return Number((raw as Asset).units);
	}
	const text = String(raw).trim();
	if (!text) return 0;
	if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
	try {
		return Number(Asset.from(text).units);
	} catch {
		return 0;
	}
}

// Project available CPU (us) or NET (bytes) once every powerup order with expires <= cutoff
// drops. Antelope prunes expired powup.order rows lazily inside eosio::powerup, so get_account
// keeps counting unpruned expired weight until another powerup runs; projecting at cutoff=now
// reveals the true available headroom, and projecting at cutoff=now+window catches multi-lease
// expirations whose loss would drop an account below its floor (Dec 2 payer NET outage).
export function getProjectedAvailable(
	data: API.v1.AccountObject,
	orders: PowerupOrder[],
	resource: 'cpu' | 'net',
	cutoff: number
): number {
	const limit = resource === 'cpu' ? data.cpu_limit : data.net_limit;
	const max = Number(limit.max);
	const used = Number(limit.current_used ?? limit.used);
	const currentAvailable = max - used;
	const weightField = resource === 'cpu' ? 'cpu_weight' : 'net_weight';

	let expiringWeight = 0;
	let totalOrderWeight = 0;
	for (const order of orders) {
		const w = Number(order[weightField]);
		if (!(w > 0)) continue;
		totalOrderWeight += w;
		if (parseExpiry(order) <= cutoff) expiringWeight += w;
	}
	if (!(expiringWeight > 0)) return currentAvailable;

	const rawAccountWeight =
		resource === 'cpu' ? data.total_resources?.cpu_weight : data.total_resources?.net_weight;
	const totalWeight = Math.max(parseWeightUnits(rawAccountWeight), totalOrderWeight);
	if (!(totalWeight > 0)) return currentAvailable;

	const remainingRatio = Math.max(0, (totalWeight - expiringWeight) / totalWeight);
	return max * remainingRatio - used;
}

export function getEffectiveAvailableResources(
	data: API.v1.AccountObject,
	orders: PowerupOrder[],
	now = Date.now()
): { cpuUs: number; netBytes: number } {
	return {
		cpuUs: getProjectedAvailable(data, orders, 'cpu', now),
		netBytes: getProjectedAvailable(data, orders, 'net', now)
	};
}

// True when the largest lease expiring inside the window outweighs the weight that
// stays after it. Using only the newest lease missed a big lease expiring next to a
// small, newer one (Nov 1 outage). After a same-size renewal it stops triggering.
function expiringOutweighsRemaining(
	orders: PowerupOrder[],
	weight: 'cpu_weight' | 'net_weight',
	cutoff: number
): boolean {
	let largestExpiring = 0;
	let remaining = 0;
	for (const order of orders) {
		const w = Number(order[weight]);
		if (!(w > 0)) continue;
		if (parseExpiry(order) <= cutoff) largestExpiring = Math.max(largestExpiring, w);
		else remaining += w;
	}
	return largestExpiring > remaining;
}

function hasExpiringWeight(
	orders: PowerupOrder[],
	weight: 'cpu_weight' | 'net_weight',
	cutoff: number
): boolean {
	return orders.some((order) => Number(order[weight]) > 0 && parseExpiry(order) <= cutoff);
}

export interface LeaseRenewalProjection {
	data: API.v1.AccountObject;
	minCpuUs?: number;
	minNetBytes?: number;
}

// An account needs a renewal when its newest/dominant CPU (or NET) lease expires within the
// window, OR when losing the leases expiring inside the window (or already expired unpruned
// leases) would drop its available CPU/NET below its configured minimum.
export function getLeaseRenewals(
	orders: PowerupOrder[],
	now = Date.now(),
	windowMinutes = MANAGER_RENEW_BEFORE_EXPIRY_MINUTES,
	projection?: LeaseRenewalProjection
): AccountRequiredResources {
	const cutoff = now + windowMinutes * 60 * 1000;
	let cpuRequired = windowMinutes > 0 && expiringOutweighsRemaining(orders, 'cpu_weight', cutoff);
	let netRequired = windowMinutes > 0 && expiringOutweighsRemaining(orders, 'net_weight', cutoff);

	if (projection) {
		const effectiveCutoff = windowMinutes > 0 ? cutoff : now;
		if (
			!cpuRequired &&
			projection.minCpuUs !== undefined &&
			hasExpiringWeight(orders, 'cpu_weight', effectiveCutoff) &&
			getProjectedAvailable(projection.data, orders, 'cpu', effectiveCutoff) < projection.minCpuUs
		) {
			cpuRequired = true;
		}
		if (
			!netRequired &&
			projection.minNetBytes !== undefined &&
			hasExpiringWeight(orders, 'net_weight', effectiveCutoff) &&
			getProjectedAvailable(projection.data, orders, 'net', effectiveCutoff) <
				projection.minNetBytes
		) {
			netRequired = true;
		}
	}

	return { cpuRequired, netRequired };
}

// Shared by managed accounts and the manager's own self-management: low free resources
// OR a lease about to expire both trigger a powerup.
export interface RenewalOptions {
	// Orders already fetched for this account (avoids a second table read).
	orders?: PowerupOrder[];
	// Renewal window in minutes; defaults to MANAGER_RENEW_BEFORE_EXPIRY_MINUTES.
	windowMinutes?: number;
	now?: number;
}

export async function getRequiredResourcesWithRenewals(
	managed: ManagedAccount,
	data: API.v1.AccountObject,
	options: RenewalOptions = {}
): Promise<AccountRequiredResources> {
	const required = getAccountRequiredResources(managed, data);
	const orders = options.orders ?? (await getPowerupOrders(managed.account));
	const renewals = getLeaseRenewals(
		orders,
		options.now ?? Date.now(),
		options.windowMinutes ?? MANAGER_RENEW_BEFORE_EXPIRY_MINUTES,
		{
			data,
			minCpuUs: Number(managed.min_ms) * 1000,
			minNetBytes: Number(managed.min_kb) * 1000
		}
	);
	if (renewals.cpuRequired || renewals.netRequired) {
		managerLog.info('Account leases expiring soon, renewing', {
			account: String(managed.account),
			...renewals
		});
	}
	return {
		cpuRequired: required.cpuRequired || renewals.cpuRequired,
		netRequired: required.netRequired || renewals.netRequired,
		ramRequired: required.ramRequired
	};
}

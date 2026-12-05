import { describe, expect, it } from 'bun:test';

import { accountData } from './helpers';

import { ManagedAccount } from '$lib/db/models/manager/account';
import {
	getEffectiveAvailableResources,
	getLeaseRenewals,
	type PowerupOrder
} from '$lib/wharf/leases';
import { getPurchaseAmounts } from '$lib/wharf/resources';

const now = Date.parse('2026-10-30T15:00:00Z');
const order = (expires: string, cpu: number, net: number): PowerupOrder => ({
	owner: 'test.gm',
	cpu_weight: cpu,
	net_weight: net,
	expires
});

describe('getLeaseRenewals', () => {
	it('renews when the newest lease expires within the window', () => {
		const orders = [order('2026-10-30T16:00:00', 100, 0), order('2026-10-30T15:30:00', 0, 100)];
		expect(getLeaseRenewals(orders, now, 120)).toEqual({ cpuRequired: true, netRequired: true });
	});
	it('does not renew when a newer lease extends past the window', () => {
		const orders = [order('2026-10-30T16:00:00', 100, 100), order('2026-10-31T14:00:00', 100, 0)];
		expect(getLeaseRenewals(orders, now, 120)).toEqual({ cpuRequired: false, netRequired: true });
	});
	it('renews a big expiring NET lease even when a small newer one remains (Nov 1 outage)', () => {
		const orders = [
			order('2026-10-30T15:30:00', 0, 50_000_000),
			order('2026-10-31T09:00:00', 0, 3_000_000),
			order('2026-10-31T14:00:00', 100, 0)
		];
		expect(getLeaseRenewals(orders, now, 120)).toEqual({ cpuRequired: false, netRequired: true });
	});
	it('ignores accounts without leases and a disabled window', () => {
		expect(getLeaseRenewals([], now, 120)).toEqual({ cpuRequired: false, netRequired: false });
		expect(getLeaseRenewals([order('2026-10-30T15:10:00', 1, 1)], now, 0)).toEqual({
			cpuRequired: false,
			netRequired: false
		});
	});
	it('renews a smaller expiring NET lease when losing it would drop headroom below min_kb (Dec 2 outage)', () => {
		// rsfui4ahy.gm had 3 NET leases totaling ~19.74M weight (max 30.4 MB, current_used 22.4 MB).
		// The ~7M lease was smaller than the 12.6M remaining, so expiringOutweighsRemaining missed
		// it, but losing it dropped max to ~19.6 MB (< 22.4 MB used -> negative NET).
		const dec2 = Date.parse('2026-12-02T00:00:00Z');
		const orders = [
			order('2026-12-02T03:52:31', 0, 6_996_213),
			order('2026-12-02T09:37:31', 0, 3_473_131),
			order('2026-12-02T17:37:01', 0, 9_124_593)
		];
		const data = accountData(
			'rsfui4ahy.gm',
			{ max: 62_000_000, used: 29_000_000 },
			'21005.0000 EOS',
			{
				net: { max: 30_436_225, used: 22_442_439 },
				totalResources: { net_weight: '1974.3937 EOS' }
			}
		);
		expect(
			getLeaseRenewals(orders, dec2, 360, { data, minCpuUs: 12_000_000, minNetBytes: 3_000_000 })
		).toEqual({ cpuRequired: false, netRequired: true });

		// Once renewed with another ~7M lease, projected available stays well above 3 MB and stops.
		const renewedOrders = [...orders, order('2026-12-03T00:00:00', 0, 6_996_213)];
		const renewedData = accountData(
			'rsfui4ahy.gm',
			{ max: 62_000_000, used: 29_000_000 },
			'21005.0000 EOS',
			{
				net: { max: 41_200_000, used: 22_442_439 },
				totalResources: { net_weight: '2674.0150 EOS' }
			}
		);
		expect(
			getLeaseRenewals(renewedOrders, dec2, 360, {
				data: renewedData,
				minCpuUs: 12_000_000,
				minNetBytes: 3_000_000
			})
		).toEqual({ cpuRequired: false, netRequired: false });
	});
	it('accounts for already-expired unpruned orders in effective available NET and purchase sizing', () => {
		const afterExpiry = Date.parse('2026-12-02T04:42:00Z');
		const orders = [
			order('2026-12-02T03:52:31', 0, 6_996_213),
			order('2026-12-02T09:37:31', 0, 3_473_131),
			order('2026-12-02T17:37:01', 0, 9_124_593)
		];
		const data = accountData(
			'rsfui4ahy.gm',
			{ max: 62_000_000, used: 29_000_000 },
			'21005.0000 EOS',
			{
				net: { max: 30_436_225, used: 22_442_439 },
				totalResources: { net_weight: '1974.3937 EOS' }
			}
		);
		const effective = getEffectiveAvailableResources(data, orders, afterExpiry);
		expect(effective.netBytes).toBeLessThan(0);
		expect(
			getLeaseRenewals(orders, afterExpiry, 0, {
				data,
				minCpuUs: 12_000_000,
				minNetBytes: 3_000_000
			})
		).toEqual({ cpuRequired: false, netRequired: true });

		const managed = ManagedAccount.from({
			account: 'rsfui4ahy.gm',
			min_ms: 12000,
			min_kb: 3000,
			min_ram_kb: 0,
			inc_ms: 20000,
			inc_kb: 5000,
			inc_ram_kb: 0,
			max_fee: '5.0000 EOS'
		});
		const amounts = getPurchaseAmounts(
			managed,
			data,
			{ cpuRequired: false, netRequired: true },
			{ orders, now: afterExpiry }
		);
		// Effective deficit (~5.8 MB) + inc_kb (5 MB) = ~10.8 MB in one powerup.
		expect(Number(amounts.kb)).toBeGreaterThan(10_000);
	});
});

describe('self-management uses the shared renewal check', () => {
	it('routes the manager account through getRequiredResourcesWithRenewals', async () => {
		const src = await Bun.file('src/lib/self-management.ts').text();
		expect(src).toContain('getRequiredResourcesWithRenewals(managed, data');
		const acct = await Bun.file('src/manager/manage/account.ts').text();
		expect(acct).toContain('getRequiredResourcesWithRenewals(managed, data');
	});
});

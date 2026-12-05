import { API, Asset, Int64 } from '@wharfkit/antelope';

import { Alerts, type AlertPayload } from '$lib/alerts';

// Minimal get_account response: CPU limit (us), optional NET limit (bytes), optional
// total_resources weights, and liquid balance.
export function accountData(
	name: string,
	cpu: { max: number; used: number },
	balance = '1234.1737 EOS',
	extras?: {
		net?: { max: number; used: number };
		totalResources?: { cpu_weight?: string; net_weight?: string };
	}
): API.v1.AccountObject {
	const net = extras?.net ?? { max: 1_000_000, used: 0 };
	return {
		account_name: name,
		cpu_limit: {
			max: Int64.from(cpu.max),
			used: Int64.from(cpu.used),
			current_used: Int64.from(cpu.used)
		},
		net_limit: {
			max: Int64.from(net.max),
			used: Int64.from(net.used),
			current_used: Int64.from(net.used)
		},
		ram_quota: Int64.from(311_749),
		ram_usage: Int64.from(87_721),
		core_liquid_balance: Asset.from(balance),
		...(extras?.totalResources
			? {
					total_resources: {
						cpu_weight: extras.totalResources.cpu_weight
							? Asset.from(extras.totalResources.cpu_weight)
							: undefined,
						net_weight: extras.totalResources.net_weight
							? Asset.from(extras.totalResources.net_weight)
							: undefined
					}
				}
			: {})
	} as unknown as API.v1.AccountObject;
}

// Alerts that record webhook payloads instead of sending them.
export function recordingAlerts(now: () => number = Date.now) {
	const sent: AlertPayload[] = [];
	const alerts = new Alerts({
		webhookUrl: 'https://hooks.example.test/rp',
		repeatMinutes: 30,
		now,
		send: async (_url, payload) => {
			sent.push(payload);
		}
	});
	return { alerts, sent };
}

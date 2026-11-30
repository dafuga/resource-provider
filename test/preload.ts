import { readFileSync } from 'fs';
import { join } from 'path';

import { createMockFetch } from './mock-fetch';

function loadTestEnv() {
	const envPath = join(import.meta.dir, '.env.test');
	for (const rawLine of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith('#')) continue;
		const eq = line.indexOf('=');
		if (eq === -1) continue;
		const key = line.slice(0, eq).trim();
		let value = line.slice(eq + 1).trim();
		if (
			(value.startsWith('"') && value.endsWith('"')) ||
			(value.startsWith("'") && value.endsWith("'"))
		) {
			value = value.slice(1, -1);
		}
		process.env[key] = value;
	}
}

loadTestEnv();

const originalFetch = globalThis.fetch;
globalThis.fetch = createMockFetch(originalFetch) as typeof globalThis.fetch;

const { runMigrations } = await import('$lib/db/migrate');
await runMigrations();

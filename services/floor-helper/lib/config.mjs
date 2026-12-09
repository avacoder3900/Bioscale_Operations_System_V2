/**
 * ~/.config/bims-floor-helper.json  {key, lanHost, port, allowedOrigins, stateFile?}
 * Only `key` is required; the rest default to the contract's values.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_ORIGINS = [
	'https://bioscale-operations-system-mongodb.vercel.app',
	'http://localhost:5176',
	'http://localhost:5180'
];

export const defaultConfigPath = () => path.join(os.homedir(), '.config', 'bims-floor-helper.json');
export const defaultStatePath = () => path.join(os.homedir(), '.config', 'bims-floor-helper-state.json');

/** Fill defaults and check a parsed config. Throws on a missing or short key. */
export function normalizeConfig(raw) {
	const c = raw && typeof raw === 'object' ? raw : {};
	const key = typeof c.key === 'string' ? c.key.trim() : '';
	if (key.length < 16) throw new Error('config: "key" must be a random string of at least 16 characters');
	const port = Number.isInteger(c.port) && c.port > 0 && c.port < 65536 ? c.port : 8790;
	const lanHost = typeof c.lanHost === 'string' ? c.lanHost.trim() : '10.77.0.81';
	const allowedOrigins = Array.isArray(c.allowedOrigins) && c.allowedOrigins.length
		? c.allowedOrigins.filter((o) => typeof o === 'string' && /^https?:\/\/[^/]+$/.test(o))
		: DEFAULT_ORIGINS;
	const stateFile = typeof c.stateFile === 'string' && c.stateFile ? c.stateFile : defaultStatePath();
	return { key, port, lanHost, allowedOrigins, stateFile };
}

export function loadConfig(file = process.env.FLOOR_HELPER_CONFIG || defaultConfigPath()) {
	return normalizeConfig(JSON.parse(fs.readFileSync(file, 'utf8')));
}

/**
 * The floor's background work: one instance per process, started only when the
 * local database is switched on, stopped cleanly (hot reload).
 */
import { describe, it, expect, vi, afterEach } from 'vitest';

const opened = vi.hoisted(() => ({ local: 0 }));
vi.mock('./db', async (orig) => ({
	...(await orig<typeof import('./db')>()),
	openLocalDb: vi.fn(async () => {
		opened.local++;
		throw new Error('connect ECONNREFUSED 127.0.0.1:27017');
	}),
	openSourceDb: vi.fn()
}));

import { floorRuntime, stopFloor, Runtime } from './runtime';

const ON = { BIMS_ROLE: 'floor', FLOOR_MONGODB_URI: 'mongodb://127.0.0.1:27017/?replicaSet=floor', MONGODB_URI: 'mongodb+srv://atlas', AGENT_API_KEY: 'k' };

afterEach(async () => {
	await stopFloor();
});

describe('floorRuntime', () => {
	it('is null and starts nothing when switched off', () => {
		expect(floorRuntime({ BIMS_ROLE: 'floor' })).toBeNull();
		expect(floorRuntime({ ...ON, VERCEL: '1' })).toBeNull();
		expect(opened.local).toBe(0);
	});

	it('is one instance per process', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const a = floorRuntime(ON);
		const b = floorRuntime(ON);
		expect(a).toBeInstanceOf(Runtime);
		expect(b).toBe(a);
		await vi.waitFor(() => expect(opened.local).toBe(1));
		// Local database down: not connected, every route falls back.
		expect(a!.local()).toBeNull();
		const st = await a!.status();
		expect(st).toMatchObject({ enabled: true, localConnected: false, mirrorSource: 'MONGODB_URI', outbox: null, mirror: { ready: false } });
		expect(st.startError).toContain('Local Database');
		expect(JSON.stringify(st)).not.toMatch(/mongodb(\+srv)?:\/\//);
		warn.mockRestore();
	});

	it('stopFloor ends the instance; the next call starts a new one', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const a = floorRuntime(ON);
		await stopFloor();
		const b = floorRuntime(ON);
		expect(b).not.toBe(a);
		await a!.started;
		warn.mockRestore();
	});
});

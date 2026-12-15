import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ connect: vi.fn(), connection: { readyState: 0, on: vi.fn(), close: vi.fn(async () => {}) } }));
vi.mock('mongoose', () => ({ default: { set: vi.fn(), connect: h.connect, connection: h.connection } }));

async function load() {
	vi.resetModules();
	delete (globalThis as Record<symbol, unknown>)[Symbol.for('bims.db.connection-opened')];
	return (await import('./connection')).connectDB;
}

describe('connectDB', () => {
	beforeEach(() => {
		vi.stubEnv('MONGODB_URI', 'mongodb://x');
		vi.spyOn(console, 'log').mockImplementation(() => {});
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		h.connect.mockReset().mockImplementation(async () => {
			h.connection.readyState = 1;
		});
		h.connection.on.mockReset();
		h.connection.readyState = 0;
	});

	it('shares one connect between concurrent first callers', async () => {
		const connectDB = await load();
		await Promise.all([connectDB(), connectDB(), connectDB()]);
		expect(h.connect).toHaveBeenCalledTimes(1);
	});

	it('never opens a second client after a disconnect (each one leaks the last)', async () => {
		const connectDB = await load();
		await connectDB();
		for (let i = 0; i < 5; i++) {
			h.connection.readyState = 0;
			for (const [event, fn] of h.connection.on.mock.calls) if (event === 'disconnected' || event === 'error') fn();
			await connectDB();
		}
		expect(h.connect).toHaveBeenCalledTimes(1);
	});

	it('retries when the first connect failed', async () => {
		const connectDB = await load();
		h.connect.mockRejectedValueOnce(new Error('no server'));
		await expect(connectDB()).rejects.toThrow('no server');
		await connectDB();
		expect(h.connect).toHaveBeenCalledTimes(2);
	});
});

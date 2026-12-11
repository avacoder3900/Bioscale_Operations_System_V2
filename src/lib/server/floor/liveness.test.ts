import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';

// The floor's liveness (2026-12-11): alive while its newest heartbeat is under 90 s old;
// the answer is cached 10 s; the floor's sender signs with the newest kept session.

const { _setLastSeenReader, floorAlive, heartbeatTicker, LIVENESS_CACHE_MS } = await import('./liveness');

const NOW = Date.parse('2026-12-11T15:00:00Z');
let seen: number | null = null;
const reader = vi.fn(async () => seen);
vi.spyOn(console, 'warn').mockImplementation(() => {});

beforeEach(() => {
	reader.mockClear();
	_setLastSeenReader(reader);
});
afterAll(() => _setLastSeenReader(null));

describe('floorAlive', () => {
	it('alive up to 90 s, silent after, silent with no heartbeat', async () => {
		seen = NOW - 89_000;
		expect(await floorAlive(NOW)).toBe(true);
		_setLastSeenReader(reader);
		seen = NOW - 91_000;
		expect(await floorAlive(NOW)).toBe(false);
		_setLastSeenReader(reader);
		seen = null;
		expect(await floorAlive(NOW)).toBe(false);
	});

	it('reads once per cache window', async () => {
		seen = NOW - 1_000;
		await floorAlive(NOW);
		await floorAlive(NOW + 5_000);
		expect(reader).toHaveBeenCalledTimes(1);
		await floorAlive(NOW + LIVENESS_CACHE_MS + 1);
		expect(reader).toHaveBeenCalledTimes(2);
	});

	it('a failed read counts as silent', async () => {
		_setLastSeenReader(async () => {
			throw new Error('down');
		});
		expect(await floorAlive(NOW)).toBe(false);
	});
});

describe('the heartbeat sender', () => {
	it('signs with the kept session, skips without one, never throws, logs only changes', async () => {
		const log = vi.fn();
		let actor: { sessionId: string; userId: string; username: string } | null = { sessionId: 'a'.repeat(64), userId: 'u1', username: 'alice' };
		const send = vi.fn(async () => ({ ok: true }));
		const tick = heartbeatTicker({ actor: async () => actor, send, log });
		expect(await tick()).toBe('sent');
		expect(await tick()).toBe('sent');
		expect(send).toHaveBeenCalledWith(actor, expect.any(Date));
		actor = null;
		expect(await tick()).toBe('no-session');
		expect(send).toHaveBeenCalledTimes(2);
		actor = { sessionId: 'b'.repeat(64), userId: 'u2', username: 'bob' };
		send.mockRejectedValueOnce(new Error('offline'));
		expect(await tick()).toBe('failed');
		expect(log).toHaveBeenCalledTimes(3);
	});
});

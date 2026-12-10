import { describe, it, expect, vi, beforeEach } from 'vitest';

// getRobotArmSetup(): which Robot Arm Setup a call is for, cached per reference,
// and null (never a throw) when there is no row or the lookup fails.

const findOne = vi.fn();
let rows: Record<string, unknown>[] = [];
let fail = false;

vi.mock('./db/connection', () => ({ connectDB: async () => {} }));
vi.mock('./db/models', () => ({
	RobotArmSetup: {
		findOne: (filter: Record<string, unknown>) => {
			findOne(filter);
			return {
				sort: () => ({
					lean: async () => {
						if (fail) throw new Error('db down');
						const match = rows
							.filter((r) => r.active !== false)
							.filter((r) =>
								Object.entries(filter).every(([k, v]) => {
									if (k === 'active') return true;
									const val = k.split('.').reduce<unknown>((o, p) => (o as Record<string, unknown>)?.[p], r);
									return val === v;
								})
							)
							.sort((a, b) => (a.number as number) - (b.number as number));
						return match[0] ?? null;
					}
				})
			};
		}
	}
}));

const SETUP1 = { _id: 's1', number: 1, name: 'B07 Arm', robotId: 'b07', armPi: { deviceId: 'robot-arm-pi' }, active: true };
const SETUP2 = { _id: 's2', number: 2, name: 'B14 Arm', robotId: 'b14', armPi: { deviceId: 'arm-pi-2' }, active: true };

async function load() {
	vi.resetModules();
	return import('./robot-arm-setup');
}

beforeEach(() => {
	findOne.mockReset();
	rows = [SETUP2, SETUP1];
	fail = false;
});

describe('getRobotArmSetup', () => {
	it('gives Setup 1 (lowest active number) with no reference', async () => {
		const { getRobotArmSetup } = await load();
		expect((await getRobotArmSetup())?._id).toBe('s1');
	});

	it('skips an inactive Setup for the default', async () => {
		rows = [{ ...SETUP1, active: false }, SETUP2];
		const { getRobotArmSetup } = await load();
		expect((await getRobotArmSetup())?._id).toBe('s2');
	});

	it('finds a Setup by id, robot, Pi device and number', async () => {
		const { getRobotArmSetup } = await load();
		expect((await getRobotArmSetup({ setupId: 's2' }))?._id).toBe('s2');
		expect((await getRobotArmSetup({ robotId: 'b14' }))?._id).toBe('s2');
		expect((await getRobotArmSetup({ deviceId: 'robot-arm-pi' }))?._id).toBe('s1');
		expect((await getRobotArmSetup({ number: 2 }))?._id).toBe('s2');
	});

	it('gives null when no Setup row exists', async () => {
		rows = [];
		const { getRobotArmSetup } = await load();
		expect(await getRobotArmSetup()).toBeNull();
	});

	it('caches a missing row for 5 minutes, not just the error retry time', async () => {
		rows = [];
		const { getRobotArmSetup, SETUP_CACHE_MS, SETUP_ERROR_CACHE_MS } = await load();
		expect(SETUP_CACHE_MS).toBe(5 * 60_000);
		vi.useFakeTimers();
		try {
			expect(await getRobotArmSetup()).toBeNull();
			rows = [SETUP1];
			vi.advanceTimersByTime(SETUP_ERROR_CACHE_MS + 1);
			expect(await getRobotArmSetup()).toBeNull();
			expect(findOne).toHaveBeenCalledTimes(1);
			vi.advanceTimersByTime(SETUP_CACHE_MS);
			expect((await getRobotArmSetup())?._id).toBe('s1');
		} finally {
			vi.useRealTimers();
		}
	});

	it('gives null instead of throwing when the lookup fails, and retries after the short error TTL', async () => {
		fail = true;
		const { getRobotArmSetup, SETUP_ERROR_CACHE_MS } = await load();
		vi.useFakeTimers();
		try {
			expect(await getRobotArmSetup()).toBeNull();
			fail = false;
			expect(await getRobotArmSetup()).toBeNull();
			expect(findOne).toHaveBeenCalledTimes(1);
			vi.advanceTimersByTime(SETUP_ERROR_CACHE_MS + 1);
			expect((await getRobotArmSetup())?._id).toBe('s1');
		} finally {
			vi.useRealTimers();
		}
	});

	it('caches each reference separately for 5 minutes, a missing row too', async () => {
		const { getRobotArmSetup, clearRobotArmSetupCache, SETUP_CACHE_MS } = await load();
		vi.useFakeTimers();
		try {
			await getRobotArmSetup();
			await getRobotArmSetup();
			await getRobotArmSetup({ robotId: 'b14' });
			expect(findOne).toHaveBeenCalledTimes(2);
			vi.advanceTimersByTime(SETUP_CACHE_MS + 1);
			await getRobotArmSetup();
			expect(findOne).toHaveBeenCalledTimes(3);
			clearRobotArmSetupCache();
			await getRobotArmSetup();
			expect(findOne).toHaveBeenCalledTimes(4);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('log stamping', () => {
	it('stamps a row with the default Setup, or an OT-2 row with its own OT-2 Setup', async () => {
		const { setupStamp, logSetupId } = await load();
		expect(await setupStamp()).toEqual({ setupId: 's1' });
		expect(await setupStamp('b14')).toEqual({ setupId: 's2' });
		expect(await logSetupId('b99')).toBeNull();
	});

	it('adds nothing for an OT-2 without an arm, or before the seed runs', async () => {
		const { setupStamp } = await load();
		expect(await setupStamp('b99')).toEqual({});
		rows = [];
		const fresh = await load();
		expect(await fresh.setupStamp()).toEqual({});
	});

	it('stamps a batch of move rows by robot, keeps stamped rows, and looks each robot up once', async () => {
		const { stampMoveRows } = await load();
		const out = await stampMoveRows([
			{ _id: 'a', device: 'gpio' },
			{ _id: 'b', device: 'ot2', robot: { _id: 'b07' } },
			{ _id: 'c', device: 'ot2', robot: { _id: 'b14' } },
			{ _id: 'd', device: 'ot2', robot: { _id: 'b99' } },
			{ _id: 'e', device: 'ot2', robot: { _id: 'b14' } },
			{ _id: 'f', setupId: 'kept' }
		]);
		expect(out.map((r) => (r as { setupId?: string }).setupId)).toEqual(['s1', 's1', 's2', undefined, 's2', 'kept']);
		expect(findOne).toHaveBeenCalledTimes(4); // default, b07, b14, b99
	});
});

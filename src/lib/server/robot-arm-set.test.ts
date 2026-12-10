import { describe, it, expect, vi, beforeEach } from 'vitest';

// getRobotArmSet(): which Robot Arm Set a call is for, cached per reference,
// and null (never a throw) when there is no row or the lookup fails.

const findOne = vi.fn();
let rows: Record<string, unknown>[] = [];
let fail = false;

vi.mock('./db/connection', () => ({ connectDB: async () => {} }));
vi.mock('./db/models', () => ({
	RobotArmSet: {
		find: () => ({
			sort: () => ({
				lean: async () => {
					if (fail) throw new Error('db down');
					return rows.filter((r) => r.active !== false).sort((a, b) => (a.number as number) - (b.number as number));
				}
			})
		}),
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

const SET1 = { _id: 's1', number: 1, name: 'B07 Set', opentron: { robotId: 'b07' }, armPi: { deviceId: 'robot-arm-pi' }, active: true };
const SET2 = { _id: 's2', number: 2, name: 'B14 Set', opentron: { robotId: 'b14' }, armPi: { deviceId: 'arm-pi-2' }, active: true };

async function load() {
	vi.resetModules();
	return import('./robot-arm-set');
}

beforeEach(() => {
	findOne.mockReset();
	rows = [SET2, SET1];
	fail = false;
});

describe('getRobotArmSet', () => {
	it('gives Set 1 (lowest active number) with no reference', async () => {
		const { getRobotArmSet } = await load();
		expect((await getRobotArmSet())?._id).toBe('s1');
	});

	it('skips an inactive Set for the default', async () => {
		rows = [{ ...SET1, active: false }, SET2];
		const { getRobotArmSet } = await load();
		expect((await getRobotArmSet())?._id).toBe('s2');
	});

	it('finds a Set by id, robot, Pi device and number', async () => {
		const { getRobotArmSet } = await load();
		expect((await getRobotArmSet({ setId: 's2' }))?._id).toBe('s2');
		expect((await getRobotArmSet({ robotId: 'b14' }))?._id).toBe('s2');
		expect((await getRobotArmSet({ deviceId: 'robot-arm-pi' }))?._id).toBe('s1');
		expect((await getRobotArmSet({ number: 2 }))?._id).toBe('s2');
	});

	it('gives null when no Set row exists', async () => {
		rows = [];
		const { getRobotArmSet } = await load();
		expect(await getRobotArmSet()).toBeNull();
	});

	it('caches a missing row for 5 minutes, not just the error retry time', async () => {
		rows = [];
		const { getRobotArmSet, SET_CACHE_MS, SET_ERROR_CACHE_MS } = await load();
		expect(SET_CACHE_MS).toBe(5 * 60_000);
		vi.useFakeTimers();
		try {
			expect(await getRobotArmSet()).toBeNull();
			rows = [SET1];
			vi.advanceTimersByTime(SET_ERROR_CACHE_MS + 1);
			expect(await getRobotArmSet()).toBeNull();
			expect(findOne).toHaveBeenCalledTimes(1);
			vi.advanceTimersByTime(SET_CACHE_MS);
			expect((await getRobotArmSet())?._id).toBe('s1');
		} finally {
			vi.useRealTimers();
		}
	});

	it('gives null instead of throwing when the lookup fails, and retries after the short error TTL', async () => {
		fail = true;
		const { getRobotArmSet, SET_ERROR_CACHE_MS } = await load();
		vi.useFakeTimers();
		try {
			expect(await getRobotArmSet()).toBeNull();
			fail = false;
			expect(await getRobotArmSet()).toBeNull();
			expect(findOne).toHaveBeenCalledTimes(1);
			vi.advanceTimersByTime(SET_ERROR_CACHE_MS + 1);
			expect((await getRobotArmSet())?._id).toBe('s1');
		} finally {
			vi.useRealTimers();
		}
	});

	it('caches each reference separately for 5 minutes, a missing row too', async () => {
		const { getRobotArmSet, clearRobotArmSetCache, SET_CACHE_MS } = await load();
		vi.useFakeTimers();
		try {
			await getRobotArmSet();
			await getRobotArmSet();
			await getRobotArmSet({ robotId: 'b14' });
			expect(findOne).toHaveBeenCalledTimes(2);
			vi.advanceTimersByTime(SET_CACHE_MS + 1);
			await getRobotArmSet();
			expect(findOne).toHaveBeenCalledTimes(3);
			clearRobotArmSetCache();
			await getRobotArmSet();
			expect(findOne).toHaveBeenCalledTimes(4);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('log stamping', () => {
	it('stamps a row with the default Set, or an OT-2 row with its own OT-2 Set', async () => {
		const { setStamp, logSetId } = await load();
		expect(await setStamp()).toEqual({ setId: 's1' });
		expect(await setStamp('b14')).toEqual({ setId: 's2' });
		expect(await logSetId('b99')).toBeNull();
	});

	it('adds nothing for an OT-2 without an arm, or before the seed runs', async () => {
		const { setStamp } = await load();
		expect(await setStamp('b99')).toEqual({});
		rows = [];
		const fresh = await load();
		expect(await fresh.setStamp()).toEqual({});
	});

	it('stamps a batch of move rows by robot, keeps stamped rows, and looks each robot up once', async () => {
		const { stampMoveRows } = await load();
		const out = await stampMoveRows([
			{ _id: 'a', device: 'gpio' },
			{ _id: 'b', device: 'ot2', robot: { _id: 'b07' } },
			{ _id: 'c', device: 'ot2', robot: { _id: 'b14' } },
			{ _id: 'd', device: 'ot2', robot: { _id: 'b99' } },
			{ _id: 'e', device: 'ot2', robot: { _id: 'b14' } },
			{ _id: 'f', setId: 'kept' }
		]);
		expect(out.map((r) => (r as { setId?: string }).setId)).toEqual(['s1', 's1', 's2', undefined, 's2', 'kept']);
		expect(findOne).toHaveBeenCalledTimes(4); // default, b07, b14, b99
	});
});

describe('keyed singletons and the picked Set (Steps 3 and 7)', () => {
	const LEGACY = { settingsId: 'default', homeId: 'home', leaseId: 'arm', endpointId: 'tunnel', deviceEventId: 'robot-arm-pi' };

	it("Set 1 (legacy ids) and no Set row keep today's ids; Set N gets ids keyed by its _id", async () => {
		const m = await load();
		expect(m.setKeys(null)).toEqual(LEGACY);
		expect(m.setKeys({ ...SET1, legacy: LEGACY })).toEqual(LEGACY);
		expect(m.setKeys(SET2)).toEqual({ settingsId: 's2', homeId: 's2', leaseId: 'arm:s2', endpointId: 'tunnel:s2', deviceEventId: 'arm-pi-2' });
	});

	it('resolves a left-out Set to the default Set, and keeps null as no Set', async () => {
		const m = await load();
		expect((await m.resolveSet())?._id).toBe('s1');
		expect(await m.resolveSet(null)).toBeNull();
		expect((await m.setKeysFor(null)).settingsId).toBe('default');
	});

	it("finds a robot's Set; a robot in no Set has none", async () => {
		const m = await load();
		expect((await m.setForRobot('b14'))?._id).toBe('s2');
		expect(await m.setForRobot('b99')).toBeNull();
		expect(await m.setForRobot(null)).toBeNull();
	});

	it('the picked Set is the cookie one, else the default Set (a stale cookie too)', async () => {
		const m = await load();
		const jar = (v?: string) => ({ get: (n: string) => (n === m.SET_COOKIE ? v : undefined) });
		expect((await m.selectedRobotArmSet(jar('s2')))?._id).toBe('s2');
		expect((await m.selectedRobotArmSet(jar()))?._id).toBe('s1');
		expect((await m.selectedRobotArmSet(jar('gone')))?._id).toBe('s1');
	});

	it('lists active Sets by number; none (or a failed read) is an empty list', async () => {
		let m = await load();
		expect((await m.listRobotArmSets()).map((s) => s._id)).toEqual(['s1', 's2']);
		rows = [];
		m = await load();
		expect(await m.listRobotArmSets()).toEqual([]);
		fail = true;
		m = await load();
		expect(await m.listRobotArmSets()).toEqual([]);
	});
});

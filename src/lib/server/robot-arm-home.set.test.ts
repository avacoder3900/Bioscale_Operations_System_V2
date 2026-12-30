import { describe, it, expect, vi, beforeEach } from 'vitest';

// Home's stand-in before the first Save is the newest active tag calibration
// OF THAT SET (ROBOT-ARM-SETS-DESIGN Step 6): Set 1 also reads calibrations taken before
// Sets, Set N only its own, and no Set row reads them all as before.

const SET1 = vi.hoisted(() => ({
	_id: 'set1',
	number: 1,
	name: 'Robot 3 B07 Set',
	opentron: { robotId: 'b07' },
	armPi: { deviceId: 'robot-arm-pi' },
	legacy: { settingsId: 'default', homeId: 'home', leaseId: 'arm', endpointId: 'tunnel', deviceEventId: 'robot-arm-pi' }
}));
const SET2 = { _id: 'set2', number: 2, name: 'Set 2', opentron: { robotId: 'b14' }, armPi: { deviceId: 'pi-2' } };

type Cal = { _id: string; setId?: string; status: string; cameraName: string; capturedAt: Date; jointSteps: Record<string, number> };
const db = vi.hoisted(() => ({ homes: new Map<string, unknown>(), cals: [] as Cal[], calQueries: [] as Record<string, unknown>[] }));

function matches(row: Cal, q: Record<string, any>): boolean {
	if (q.status && row.status !== q.status) return false;
	if ('setId' in q) {
		const want = q.setId;
		const id = row.setId ?? null;
		if (want && typeof want === 'object' && '$in' in want) return (want.$in as unknown[]).includes(id);
		return id === want;
	}
	return true;
}

vi.mock('$lib/server/db', () => ({ connectDB: async () => {}, AuditLog: { create: async () => {} }, generateId: () => 'id' }));
vi.mock('./robot-arm-change-log', () => ({ logArmChange: async () => {} }));
vi.mock('$lib/server/db/models', () => ({
	RobotArmHome: {
		findById: (id: string) => ({ lean: async () => db.homes.get(id) ?? null }),
		updateOne: async () => ({})
	},
	RobotArmTagCalibration: {
		findOne: (q: Record<string, unknown>) => {
			db.calQueries.push(q);
			const rows = db.cals.filter((c) => matches(c, q)).sort((a, b) => +b.capturedAt - +a.capturedAt);
			const chain = { sort: () => chain, select: () => chain, lean: async () => rows[0] ?? null };
			return chain;
		}
	}
}));
vi.mock('./robot-arm-set', async (importActual) => {
	const actual = await importActual<typeof import('./robot-arm-set')>();
	return { ...actual, resolveSet: async (set?: unknown) => (set === undefined ? SET1 : set) };
});

const { getHome } = await import('./robot-arm-home');

const steps = (base: number) => ({ '1': base, '2': base + 1, '3': base + 2, '4': base + 3, '5': base + 4 });

beforeEach(() => {
	db.homes.clear();
	db.calQueries.length = 0;
	db.cals = [
		{ _id: 'legacy', status: 'active', cameraName: 'external', capturedAt: new Date('2026-11-01'), jointSteps: steps(1000) },
		{ _id: 'c2', setId: 'set2', status: 'active', cameraName: 'external', capturedAt: new Date('2026-12-10'), jointSteps: steps(2000) }
	];
});

describe('Home fallback per Set', () => {
	it("Set 1 falls back to its calibration from before Sets, not Set 2's newer one", async () => {
		const h = await getHome(SET1 as never);
		expect(h.source).toBe('calibration');
		expect(h.positions).toEqual([1000, 1001, 1002, 1003, 1004]);
	});

	it('the default Set is Set 1', async () => {
		expect((await getHome()).positions).toEqual([1000, 1001, 1002, 1003, 1004]);
	});

	it("Set 2 falls back to its own calibration only", async () => {
		const h = await getHome(SET2 as never);
		expect(h.source).toBe('calibration');
		expect(h.positions).toEqual([2000, 2001, 2002, 2003, 2004]);
	});

	it('a Set with no calibration and no saved Home has none', async () => {
		db.cals = db.cals.filter((c) => c.setId !== 'set2');
		expect(await getHome(SET2 as never)).toMatchObject({ positions: null, source: 'none' });
	});

	it('no Set row reads every calibration, as before Sets', async () => {
		expect((await getHome(null)).positions).toEqual([2000, 2001, 2002, 2003, 2004]);
		expect(db.calQueries.at(-1)).not.toHaveProperty('setId');
	});

	it("a saved Home wins, keyed 'home' for Set 1 and by id for Set N", async () => {
		db.homes.set('home', { positions: [1, 2, 3, 4, 5] });
		db.homes.set('set2', { positions: [6, 7, 8, 9, 10] });
		expect((await getHome(SET1 as never)).positions).toEqual([1, 2, 3, 4, 5]);
		expect(await getHome(SET2 as never)).toMatchObject({ positions: [6, 7, 8, 9, 10], source: 'saved' });
	});
});

import { describe, it, expect } from 'vitest';
import { andFilter, ownsUnstampedRows, setIdStamp, setLogFilter, setMoveFilter } from './robot-arm-set-logs';

// Reading the logs by Robot Arm Set (ROBOT-ARM-SETS-DESIGN "Rows Written Before Step 4").

const B07 = '2vIu0fzsbqzkZ7_Zjj3h2';
const SET1 = { _id: 'zj2Gx2Sk2iIveOO2LpecV', number: 1, opentron: { robotId: B07 } };
const SET2 = { _id: 'set2', number: 2, opentron: { robotId: 'b14' } };

/** Just enough of MongoDB's matching for these filters: equality, null = missing, $in, $or, $and. */
function matches(row: Record<string, unknown>, q: Record<string, unknown>): boolean {
	return Object.entries(q).every(([k, cond]) => {
		if (k === '$or') return (cond as Record<string, unknown>[]).some((c) => matches(row, c));
		if (k === '$and') return (cond as Record<string, unknown>[]).every((c) => matches(row, c));
		const v = k.split('.').reduce<unknown>((o, p) => (o == null ? undefined : (o as Record<string, unknown>)[p]), row);
		const eq = (want: unknown) => (want === null ? v === null || v === undefined : v === want);
		if (cond && typeof cond === 'object' && '$in' in (cond as object)) return ((cond as { $in: unknown[] }).$in).some(eq);
		return eq(cond);
	});
}

const moves = [
	{ _id: 'arm-old', device: 'arm' },
	{ _id: 'gpio-old', device: 'gpio' },
	{ _id: 'b07-old', device: 'ot2', robot: { _id: B07, name: 'Robot 3 B07' } },
	{ _id: 'r04-old', device: 'ot2', robot: { _id: 'r04', name: 'Robot R04' } },
	{ _id: 'arm-s1', device: 'arm', setId: SET1._id },
	{ _id: 'b07-s1', device: 'ot2', robot: { _id: B07 }, setId: SET1._id },
	{ _id: 'arm-s2', device: 'arm', setId: 'set2' },
	{ _id: 'b14-s2', device: 'ot2', robot: { _id: 'b14' }, setId: 'set2' }
];
const pick = (q: Record<string, unknown>) => moves.filter((r) => matches(r, q)).map((r) => r._id);

describe('Movement Log rows by Set', () => {
	it('Set 1 reads its own rows plus the old arm rows and old rows of its Opentron', () => {
		expect(pick(setMoveFilter(SET1))).toEqual(['arm-old', 'gpio-old', 'b07-old', 'arm-s1', 'b07-s1']);
	});

	it("an old row of an Opentron in no Set belongs to no Set", () => {
		expect(pick(setMoveFilter(SET1))).not.toContain('r04-old');
		expect(pick(setMoveFilter(SET2))).not.toContain('r04-old');
	});

	it("Set N reads only rows stamped with its id, never Set 1's or the old ones", () => {
		expect(pick(setMoveFilter(SET2))).toEqual(['arm-s2', 'b14-s2']);
	});

	it('no Set row: every row, as before', () => {
		expect(setMoveFilter(null)).toEqual({});
		expect(setMoveFilter(undefined)).toEqual({});
		expect(pick(setMoveFilter(null))).toHaveLength(moves.length);
	});

	it('keeps a device filter beside the Set', () => {
		const q = andFilter({ device: 'gpio' }, setMoveFilter(SET1));
		expect(pick(q)).toEqual(['gpio-old']);
		expect(pick(andFilter({ device: 'gpio' }, setMoveFilter(SET2)))).toEqual([]);
	});
});

describe('the other logs by Set', () => {
	const rows = [{ _id: 'old' }, { _id: 'old-null', setId: null }, { _id: 's1', setId: SET1._id }, { _id: 's2', setId: 'set2' }];
	const pickRows = (q: Record<string, unknown>) => rows.filter((r) => matches(r, q)).map((r) => r._id);

	it('Set 1 reads every row without a setId plus its own', () => {
		expect(setLogFilter(SET1)).toEqual({ setId: { $in: [SET1._id, null] } });
		expect(pickRows(setLogFilter(SET1))).toEqual(['old', 'old-null', 's1']);
	});

	it('Set N reads only its own', () => {
		expect(setLogFilter(SET2)).toEqual({ setId: 'set2' });
		expect(pickRows(setLogFilter(SET2))).toEqual(['s2']);
	});

	it('no Set row filters nothing', () => {
		expect(setLogFilter(null)).toEqual({});
	});
});

describe('helpers', () => {
	it('only Set 1 owns the unstamped rows', () => {
		expect(ownsUnstampedRows(SET1)).toBe(true);
		expect(ownsUnstampedRows(SET2)).toBe(false);
		expect(ownsUnstampedRows(null)).toBe(false);
	});

	it('andFilter drops an empty side and nests two real ones', () => {
		expect(andFilter({ a: 1 }, {})).toEqual({ a: 1 });
		expect(andFilter({}, { b: 2 })).toEqual({ b: 2 });
		expect(andFilter({ a: 1 }, { b: 2 })).toEqual({ $and: [{ a: 1 }, { b: 2 }] });
	});

	it('setIdStamp stamps a Set and nothing without one', () => {
		expect(setIdStamp(SET2)).toEqual({ setId: 'set2' });
		expect(setIdStamp(null)).toEqual({});
	});
});

import { describe, it, expect, vi } from 'vitest';

// Calibrate data per Robot Arm Set (ROBOT-ARM-SETS-DESIGN Step 6): Set 1 reads its own
// rows and every row from before Sets; Set N reads only its own; no Set row
// changes nothing. R2 keys get a prefix only for Set N's new uploads.

const SET1 = vi.hoisted(() => ({
	_id: 'zj2Gx2Sk2iIveOO2LpecV',
	number: 1,
	name: 'Robot 3 B07 Set',
	opentron: { robotId: 'b07' },
	armPi: { deviceId: 'robot-arm-pi' },
	legacy: { settingsId: 'default', homeId: 'home', leaseId: 'arm', endpointId: 'tunnel', deviceEventId: 'robot-arm-pi' }
}));
const SET2 = { _id: 's2', number: 2, name: 'Set 2', opentron: { robotId: 'b14' }, armPi: { deviceId: 'pi-2' }, legacy: null };

vi.mock('./robot-arm-set', () => ({
	resolveSet: async (set?: unknown) => (set === undefined ? SET1 : set),
	getRobotArmSet: async (ref: { setId?: string }) => (ref.setId === SET1._id ? SET1 : ref.setId === 's2' ? SET2 : null)
}));

const { ownsUnstampedRows, setDataFilter, setDataStamp, rowInSet, setR2Key, setR2KeyForId, setDataFilterFor, setDataStampFor } = await import('./robot-arm-set-data');

describe('which rows a Set reads', () => {
	it('Set 1 owns rows without setId; Set N does not; no Set row owns everything', () => {
		expect(ownsUnstampedRows(SET1)).toBe(true);
		expect(ownsUnstampedRows(SET2)).toBe(false);
		expect(ownsUnstampedRows({ ...SET2, legacy: { settingsId: null } } as never)).toBe(false);
		expect(ownsUnstampedRows(null)).toBe(true);
	});

	it('filters: Set 1 = its id or none, Set N = its id, no Set = no filter', () => {
		expect(setDataFilter(SET1)).toEqual({ setId: { $in: [SET1._id, null] } });
		expect(setDataFilter(SET2)).toEqual({ setId: 's2' });
		expect(setDataFilter(null)).toEqual({});
	});

	it('rowInSet matches the filter in memory', () => {
		const legacy: { setId?: string } = {};
		const one = { setId: SET1._id };
		const two = { setId: 's2' };
		expect([legacy, one, two].map((r) => rowInSet(r, SET1))).toEqual([true, true, false]);
		expect([legacy, one, two].map((r) => rowInSet(r, SET2))).toEqual([false, false, true]);
		expect([legacy, one, two].map((r) => rowInSet(r, null))).toEqual([true, true, true]);
		expect(rowInSet(null, SET1)).toBe(false);
	});

	it('left out = the default Set', async () => {
		expect(await setDataFilterFor()).toEqual({ setId: { $in: [SET1._id, null] } });
		expect(await setDataFilterFor(SET2)).toEqual({ setId: 's2' });
		expect(await setDataFilterFor(null)).toEqual({});
	});
});

describe('stamping new rows', () => {
	it('stamps the Set, or nothing with no Set row', async () => {
		expect(setDataStamp(SET1)).toEqual({ setId: SET1._id });
		expect(setDataStamp(SET2)).toEqual({ setId: 's2' });
		expect(setDataStamp(null)).toEqual({});
		expect(await setDataStampFor()).toEqual({ setId: SET1._id });
		expect(await setDataStampFor(null)).toEqual({});
	});
});

describe('R2 keys of new uploads', () => {
	it("Set 1 and no Set keep today's key; Set N gets its id as a prefix", () => {
		const key = 'robot-arm/deleted-recordings/abc.json';
		expect(setR2Key(SET1, key)).toBe(key);
		expect(setR2Key(null, key)).toBe(key);
		expect(setR2Key(SET2, key)).toBe(`s2/${key}`);
	});

	it('by a row setId: none and Set 1 keep the key, Set N and an unknown Set are prefixed', async () => {
		const key = 'robot-arm/pose-reference/external/p1/t.jpg';
		expect(await setR2KeyForId(null, key)).toBe(key);
		expect(await setR2KeyForId(SET1._id, key)).toBe(key);
		expect(await setR2KeyForId('s2', key)).toBe(`s2/${key}`);
		expect(await setR2KeyForId('gone', key)).toBe(`gone/${key}`);
	});
});

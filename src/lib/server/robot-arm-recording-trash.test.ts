import { describe, it, expect, vi } from 'vitest';

// The recording trash per Robot Arm Set (ROBOT-ARM-SETS-DESIGN Step 6): Set 1 keeps
// today's R2 keys and sees the rows from before Sets; Set N's new copies go
// under its id and its Recover list shows only its own rows.

const { SET1, SET2 } = vi.hoisted(() => ({
	SET1: {
		_id: 'set1',
		number: 1,
		name: 'Robot 3 B07 Set',
		opentron: { robotId: 'b07' },
		armPi: { deviceId: 'robot-arm-pi' },
		legacy: { settingsId: 'default', homeId: 'home', leaseId: 'arm', endpointId: 'tunnel', deviceEventId: 'robot-arm-pi' }
	},
	SET2: { _id: 'set2', number: 2, name: 'Set 2', opentron: { robotId: 'b14' }, armPi: { deviceId: 'pi-2' } }
}));
vi.mock('./robot-arm-set', () => ({ resolveSet: async (set?: unknown) => (set === undefined ? SET1 : set) }));

const { recordingTrashKey, recordingTrashFor } = await import('./robot-arm-recording-trash');

describe('recording trash per Set', () => {
	it("keys: today's for Set 1 and no Set row, prefixed for Set N", () => {
		expect(recordingTrashKey(SET1 as never, 'abc')).toBe('robot-arm/deleted-recordings/abc.json');
		expect(recordingTrashKey(null, 'abc')).toBe('robot-arm/deleted-recordings/abc.json');
		expect(recordingTrashKey(SET2 as never, 'abc')).toBe('set2/robot-arm/deleted-recordings/abc.json');
	});

	it('the default Set (Set 1): stamped, reads its rows and those from before Sets', async () => {
		const t = await recordingTrashFor();
		expect(t.stamp).toEqual({ setId: 'set1' });
		expect(t.filter).toEqual({ setId: { $in: ['set1', null] } });
		expect(t.key('abc')).toBe('robot-arm/deleted-recordings/abc.json');
	});

	it('Set N: its own rows only, its own prefix', async () => {
		const t = await recordingTrashFor(SET2 as never);
		expect(t.stamp).toEqual({ setId: 'set2' });
		expect(t.filter).toEqual({ setId: 'set2' });
		expect(t.key('abc')).toBe('set2/robot-arm/deleted-recordings/abc.json');
	});

	it('no Set row: nothing stamped or filtered', async () => {
		const t = await recordingTrashFor(null);
		expect(t.stamp).toEqual({});
		expect(t.filter).toEqual({});
	});
});

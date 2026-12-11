import { describe, it, expect, vi, beforeEach } from 'vitest';

// The R2 trash per Robot Arm Set (ROBOT-ARM-SETS-DESIGN Step 6): a trash row carries its
// item's Set; a Set N item's copy goes under `<setId>/`, Set 1 and items from
// before Sets keep today's keys.

const { SET1, SET2, items, entries, uploads } = vi.hoisted(() => ({
	SET1: {
		_id: 'set1',
		number: 1,
		name: 'Robot 3 B07 Set',
		opentron: { robotId: 'b07' },
		armPi: { deviceId: 'robot-arm-pi' },
		legacy: { settingsId: 'default', homeId: 'home', leaseId: 'arm', endpointId: 'tunnel', deviceEventId: 'robot-arm-pi' }
	},
	SET2: { _id: 'set2', number: 2, name: 'Set 2', opentron: { robotId: 'b14' }, armPi: { deviceId: 'pi-2' }, legacy: null },
	items: new Map<string, Record<string, unknown>>(),
	entries: [] as Record<string, unknown>[],
	uploads: new Map<string, Buffer>()
}));

vi.mock('$lib/server/services/r2', () => ({
	uploadViaWorker: async (b: Buffer, key: string) => {
		uploads.set(key, b);
		return key;
	},
	downloadViaWorker: async (key: string) => uploads.get(key)!,
	deleteViaWorker: async () => {}
}));
vi.mock('$lib/server/db/connection', () => ({ connectDB: async () => {} }));
vi.mock('$lib/server/db', () => ({ AuditLog: { create: async () => {} }, generateId: () => 'e1' }));
const tagCalibrations = {
	findById: (id: string) => ({ lean: async () => items.get(id) ?? null }),
	deleteOne: async ({ _id }: { _id: string }) => ({ deletedCount: items.delete(_id) ? 1 : 0 })
};
vi.mock('$lib/server/db/models', () => ({
	ArmWaxFillSettings: {},
	RobotArmArchiveEntry: { create: async (row: Record<string, unknown>) => entries.push(row) },
	RobotArmCameraPreset: {},
	RobotArmMoveSet: {},
	RobotArmPose: {},
	RobotArmPoseCalibration: {},
	RobotArmRecordingCleanup: {},
	RobotArmSequence: {},
	RobotArmTagCalibration: tagCalibrations
}));
vi.mock('./robot-arm-set', () => ({
	getRobotArmSet: async (ref: { setId?: string }) => (ref.setId === 'set1' ? SET1 : ref.setId === 'set2' ? SET2 : null)
}));

const { archiveR2Key, archiveToR2 } = await import('./robot-arm-archive');
const user = { _id: 'u1', username: 'alejandro' };

beforeEach(() => {
	items.clear();
	entries.length = 0;
	uploads.clear();
});

describe('R2 trash keys per Set', () => {
	it("Set 1 and rows from before Sets keep today's key; Set N gets its prefix", async () => {
		expect(await archiveR2Key('tag_calibration', 'c1', 'e1')).toBe('robot-arm/archive/tag_calibration/c1-e1.json');
		expect(await archiveR2Key('tag_calibration', 'c1', 'e1', 'set1')).toBe('robot-arm/archive/tag_calibration/c1-e1.json');
		expect(await archiveR2Key('tag_calibration', 'c1', 'e1', 'set2')).toBe('set2/robot-arm/archive/tag_calibration/c1-e1.json');
		expect(await archiveR2Key('camera_preset', 'p1', 'e1', 'gone')).toBe('gone/robot-arm/archive/camera_preset/p1-e1.json');
	});
});

describe('archiveToR2 stamps the trash row with the item Set', () => {
	it('a Set 2 calibration: row stamped set2, copy under set2/', async () => {
		items.set('c2', { _id: 'c2', setId: 'set2', cameraName: 'external' });
		await archiveToR2(user, 'tag_calibration', 'c2', { skipInUse: true });
		expect(entries[0]).toMatchObject({ itemId: 'c2', setId: 'set2', r2Key: 'set2/robot-arm/archive/tag_calibration/c2-e1.json' });
		expect([...uploads.keys()]).toEqual(['set2/robot-arm/archive/tag_calibration/c2-e1.json']);
	});

	it("a calibration from before Sets: no setId, today's key", async () => {
		items.set('c0', { _id: 'c0', cameraName: 'external' });
		await archiveToR2(user, 'tag_calibration', 'c0', { skipInUse: true });
		expect(entries[0]).not.toHaveProperty('setId');
		expect(entries[0]).toMatchObject({ r2Key: 'robot-arm/archive/tag_calibration/c0-e1.json' });
	});

	it("a Set 1 calibration: stamped set1, today's key", async () => {
		items.set('c1', { _id: 'c1', setId: 'set1', cameraName: 'external' });
		await archiveToR2(user, 'tag_calibration', 'c1', { skipInUse: true });
		expect(entries[0]).toMatchObject({ setId: 'set1', r2Key: 'robot-arm/archive/tag_calibration/c1-e1.json' });
	});
});

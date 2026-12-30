import { describe, it, expect, vi, beforeEach } from 'vitest';

// Camera presets per Robot Arm Set (ROBOT-ARM-SETS-DESIGN Step 6): new presets carry the
// Set, Set 1 also lists the presets saved before Sets, Set N only its own, and
// the camera read goes to that Set's Pi. No camera is written here.

const { SET1, SET2, db, clients } = vi.hoisted(() => ({
	SET1: {
		_id: 'set1',
		number: 1,
		name: 'Robot 3 B07 Set',
		opentron: { robotId: 'b07' },
		armPi: { deviceId: 'robot-arm-pi' },
		legacy: { settingsId: 'default', homeId: 'home', leaseId: 'arm', endpointId: 'tunnel', deviceEventId: 'robot-arm-pi' }
	},
	SET2: { _id: 'set2', number: 2, name: 'Set 2', opentron: { robotId: 'b14' }, armPi: { deviceId: 'pi-2' } },
	db: { created: [] as Record<string, unknown>[], finds: [] as Record<string, unknown>[] },
	clients: [] as unknown[]
}));

vi.mock('$lib/server/db', () => ({ connectDB: async () => {}, AuditLog: { create: async () => {} }, generateId: () => 'p-new' }));
vi.mock('./robot-arm-change-log', () => ({ logArmChange: async () => {} }));
vi.mock('$lib/server/db/models', () => ({
	RobotArmCameraPreset: {
		find: (q: Record<string, unknown>) => {
			db.finds.push(q);
			const chain = { sort: () => chain, lean: async () => [] };
			return chain;
		},
		findOne: (q: Record<string, unknown>) => {
			db.finds.push(q);
			return { lean: async () => null };
		},
		create: async (doc: Record<string, unknown>) => {
			db.created.push(doc);
			return { _id: doc._id, toObject: () => doc };
		}
	}
}));
vi.mock('./robot-arm-client', () => ({
	armClientFor: (set: unknown) => {
		clients.push(set);
		return { getCameraControls: async () => ({ available: true, device: '/dev/video4', controls: [{ id: 'gain', value: 32 }] }) };
	}
}));
vi.mock('./robot-arm-set', () => ({ resolveSet: async (set?: unknown) => (set === undefined ? SET1 : set) }));

const { listPresets, savePreset, applyPreset } = await import('./robot-arm-camera-presets');
const user = { _id: 'u1', username: 'alejandro' };

beforeEach(() => {
	db.created.length = 0;
	db.finds.length = 0;
	clients.length = 0;
});

describe('camera presets per Set', () => {
	it("stamps a new preset with its Set and reads that Set's camera", async () => {
		await savePreset(user, 'external', { name: 'Blinds Open' }, SET2 as never);
		expect(db.created[0]).toMatchObject({ setId: 'set2', cameraName: 'external', values: { gain: 32 } });
		expect(clients).toEqual([SET2]);
	});

	it('left out = the default Set: stamped Set 1, the default client', async () => {
		await savePreset(user, 'external', { name: 'Blinds Open' });
		expect(db.created[0]).toMatchObject({ setId: 'set1' });
		expect(clients).toEqual([undefined]);
	});

	it('no Set row: no stamp, as before Sets', async () => {
		await savePreset(user, 'external', { name: 'Blinds Open' }, null);
		expect(db.created[0]).not.toHaveProperty('setId');
	});

	it('Set 1 lists its own and the pre-Set presets; Set N only its own', async () => {
		await listPresets('external', {}, SET1 as never);
		await listPresets('external', {}, SET2 as never);
		expect(db.finds[0]).toMatchObject({ cameraName: 'external', setId: { $in: ['set1', null] } });
		expect(db.finds[1]).toMatchObject({ cameraName: 'external', setId: 'set2' });
	});

	it("Set N cannot apply another Set's preset: the lookup is scoped to the Set", async () => {
		await expect(applyPreset(user, 'external', 'p1', SET2 as never)).rejects.toThrow(/not found/);
		expect(db.finds[0]).toMatchObject({ _id: 'p1', setId: 'set2' });
		expect(clients).toEqual([]);
	});
});

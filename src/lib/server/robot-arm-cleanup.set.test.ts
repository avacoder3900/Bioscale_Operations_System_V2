import { describe, it, expect, vi, beforeEach } from 'vitest';

// Recording clean-ups per Robot Arm Set (ROBOT-ARM-SETS-DESIGN Step 6): a new draft
// carries the Set of the Pi its recording is on, and the list shows the Set's
// drafts (Set 1 also those from before Sets).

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
	db: { created: [] as Record<string, unknown>[], matches: [] as Record<string, unknown>[] },
	clients: [] as unknown[]
}));

vi.mock('$lib/server/db', () => ({ connectDB: async () => {}, AuditLog: { create: async () => {} }, generateId: () => 'draft-1' }));
vi.mock('$lib/server/db/models', () => ({
	RobotArmMoveSet: {},
	RobotArmPose: {},
	RobotArmRecordingCleanup: {
		create: async (doc: Record<string, unknown>) => db.created.push(doc),
		aggregate: async (stages: { $match?: Record<string, unknown> }[]) => {
			db.matches.push(stages[0].$match!);
			return [];
		}
	}
}));
vi.mock('$lib/server/robot-arm-client', () => ({
	robotArm: {},
	armClientFor: (set: unknown) => {
		clients.push(set);
		return { listRecordings: async () => ({ recordings: [{ name: 'take-1.jsonl', modified: 'm', size_bytes: 10 }] }) };
	}
}));
vi.mock('$lib/server/robot-arm-archive', () => ({ archiveToR2: async () => ({}), ArchiveError: class extends Error {} }));
vi.mock('$lib/server/robot-arm-set', () => ({ resolveSet: async (set?: unknown) => (set === undefined ? SET1 : set) }));
vi.mock('./robot-arm-set', () => ({ resolveSet: async (set?: unknown) => (set === undefined ? SET1 : set) }));

const { insertCleanup, listCleanups } = await import('./robot-arm-cleanup');
const user = { _id: 'u1', username: 'alejandro' };
const source = {
	name: 'take-1.jsonl',
	header: null,
	rateHz: 30,
	jointNames: [],
	rawT: [0, 0.5, 1, 1.5],
	rawGoal: [
		[2048, 2048, 2048, 2048, 2048, 2048],
		[2148, 2048, 2048, 2048, 2048, 2048],
		[2248, 2048, 2048, 2048, 2048, 2048],
		[2248, 2048, 2048, 2048, 2048, 2048]
	]
};

beforeEach(() => {
	db.created.length = 0;
	db.matches.length = 0;
	clients.length = 0;
});

describe('recording clean-ups per Set', () => {
	it("a new draft carries the Set and reads that Set's Pi", async () => {
		await insertCleanup(user, { source, split: { thresholdSteps: 20, pauseS: 0.3 }, set: SET2 as never });
		expect(db.created[0]).toMatchObject({ setId: 'set2', sourceName: 'take-1.jsonl', sourceModified: 'm' });
		expect(clients).toEqual([SET2]);
	});

	it('left out = the default Set (Set 1)', async () => {
		await insertCleanup(user, { source, split: { thresholdSteps: 20, pauseS: 0.3 } });
		expect(db.created[0]).toMatchObject({ setId: 'set1' });
		expect(clients).toEqual([undefined]);
	});

	it('the list is the Set’s drafts; Set 1 also those from before Sets', async () => {
		await listCleanups();
		await listCleanups(SET2 as never);
		expect(db.matches).toEqual([
			{ status: 'draft', setId: { $in: ['set1', null] } },
			{ status: 'draft', setId: 'set2' }
		]);
	});
});

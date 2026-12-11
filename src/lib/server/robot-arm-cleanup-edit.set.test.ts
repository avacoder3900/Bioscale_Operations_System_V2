import { describe, it, expect, vi, beforeEach } from 'vitest';

// Clean-up editing per Robot Arm Set (2026-12-11): a draft opens, saves and archives only
// from its own Set (Set 1 also reads drafts without setId), its arm buttons go to that
// Set's Pi, and Send To Animate makes poses and a move set in that Set's Teach library.

const h = vi.hoisted(() => {
	const SET1 = { _id: 's1', number: 1, name: 'Robot 3 B07 Set', opentron: { robotId: 'b07' }, armPi: { deviceId: 'robot-arm-pi' }, legacy: { settingsId: 'default' } };
	const SET2 = { _id: 's2', number: 2, name: 'Set 2', opentron: { robotId: 'b14' }, armPi: { deviceId: 'pi-2' } };
	const draft = {
		_id: 'd1',
		title: 'take-1',
		sourceName: 'take-1.jsonl',
		status: 'draft',
		rateHz: 30,
		rawT: [0, 1],
		rawGoal: [
			[2048, 2048, 2048, 2048, 2048, 2048],
			[2148, 2048, 2048, 2048, 2048, 2048]
		],
		start: { '1': 2048, '2': 2048, '3': 2048, '4': 2048, '5': 2048, '6': 2048 },
		steps: [{ id: 'st1', moves: [{ servoId: 1, to: 2148 }], durationS: 1, pauseAfterS: 0 }]
	};
	return {
		SET1,
		SET2,
		draft,
		finds: [] as Record<string, unknown>[],
		poseFinds: [] as Record<string, unknown>[],
		poses: [] as Record<string, unknown>[],
		moveSets: [] as Record<string, unknown>[],
		calls: [] as { set: unknown; method: string }[]
	};
});

vi.mock('$lib/server/db', () => ({ connectDB: async () => {}, AuditLog: { create: async () => {} }, generateId: () => 'gen' }));
vi.mock('$lib/server/db/models', () => ({
	RobotArmMoveSet: { create: async (d: Record<string, unknown>) => h.moveSets.push(d), find: () => ({ select: () => ({ lean: async () => [] }) }) },
	RobotArmPose: {
		find: (f: Record<string, unknown>) => {
			h.poseFinds.push(f);
			return { select: () => ({ lean: async () => [] }) };
		},
		insertMany: async (docs: Record<string, unknown>[]) => h.poses.push(...docs)
	},
	RobotArmRecordingCleanup: {
		findOne: (f: Record<string, unknown>) => {
			h.finds.push(f);
			const hit = { ...h.draft };
			const r = { lean: async () => hit, select: () => ({ lean: async () => hit }) };
			return r;
		},
		updateOne: async (f: Record<string, unknown>) => {
			h.finds.push(f);
			return { matchedCount: 1 };
		}
	}
}));
vi.mock('$lib/server/robot-arm-client', () => ({
	armClientFor: (set: unknown) => ({
		getActive: async () => {
			h.calls.push({ set, method: 'getActive' });
			return { active: null };
		},
		listServos: async () => {
			h.calls.push({ set, method: 'listServos' });
			return [1, 2, 3, 4, 5, 6].map((id) => ({ id, position: 2048 }));
		},
		jogJoint: async () => h.calls.push({ set, method: 'jogJoint' })
	})
}));
vi.mock('$lib/server/robot-arm-archive', () => ({ archiveToR2: async () => ({}), ArchiveError: class extends Error {} }));
vi.mock('$lib/server/robot-arm-set', () => ({
	resolveSet: async (set?: unknown) => (set === undefined ? h.SET1 : set),
	setStamp: async () => ({ setId: 's1' })
}));

const { getCleanup, saveCleanup, readArm, moveArm, sendToAnimate, archiveCleanup } = await import('./robot-arm-cleanup');
const user = { _id: 'u1', username: 'alex' };

beforeEach(() => {
	for (const a of [h.finds, h.poseFinds, h.poses, h.moveSets, h.calls]) a.length = 0;
});

describe('a draft opens and saves only from its own Set', () => {
	it("Set 2 asks for Set 2's draft; Set 1 also for one without setId", async () => {
		await getCleanup('d1', h.SET2 as never);
		await getCleanup('d1', h.SET1 as never);
		expect(h.finds).toEqual([
			{ _id: 'd1', status: 'draft', setId: 's2' },
			{ _id: 'd1', status: 'draft', setId: { $in: ['s1', null] } }
		]);
	});

	it('Save and Archive filter the same way', async () => {
		await saveCleanup(user, 'd1', JSON.stringify({ start: h.draft.start, steps: [] }), h.SET2 as never);
		await archiveCleanup(user, 'd1', h.SET2 as never);
		expect(h.finds.every((f) => f.setId === 's2')).toBe(true);
	});

	it('left out: the default Set (Set 1)', async () => {
		await getCleanup('d1');
		expect(h.finds[0]).toMatchObject({ setId: { $in: ['s1', null] } });
	});
});

describe("the editor's arm buttons", () => {
	it("Read Arm and Move Arm go to the picked Set's Pi", async () => {
		await readArm(h.SET2 as never);
		await moveArm(user, 'd1', 'Start', { '1': 2100 }, h.SET2 as never);
		expect(h.calls.length).toBeGreaterThan(2);
		expect(h.calls.every((c) => c.set === h.SET2)).toBe(true);
		expect(h.calls.some((c) => c.method === 'jogJoint')).toBe(true);
	});
});

describe('Send To Animate', () => {
	it("makes the poses and the move set in Set 2's library, names checked within Set 2", async () => {
		await sendToAnimate(user, 'd1', { name: 'Take', easing: 'ease', set: h.SET2 as never });
		expect(h.poseFinds[0]).toEqual({ archivedAt: null, setId: 's2' });
		expect(h.poses.length).toBeGreaterThan(0);
		expect(h.poses.every((p) => p.setId === 's2')).toBe(true);
		expect(h.moveSets[0]).toMatchObject({ setId: 's2', name: 'Take' });
	});

	it("Set 1: stamped s1, names checked against Set 1's poses and those without setId", async () => {
		await sendToAnimate(user, 'd1', { name: 'Take', easing: 'ease', set: h.SET1 as never });
		expect(h.poseFinds[0]).toEqual({ archivedAt: null, setId: { $in: ['s1', null] } });
		expect(h.moveSets[0]).toMatchObject({ setId: 's1' });
	});
});

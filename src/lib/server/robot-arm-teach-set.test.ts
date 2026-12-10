import { describe, it, expect, vi, beforeEach } from 'vitest';

// Teach data per Robot Arm Set (ROBOT-ARM-SETS-DESIGN Step 6): poses, move sets and
// sequences are stamped with the picked Set, Set 1 also reads the rows from
// before Step 6 (no setId), Set N reads only its own, plays drive the picked
// Set's arm under its lease, and Import makes an independent copy.

type Row = Record<string, any>;

const h = vi.hoisted(() => {
	const clone = <T>(v: T): T => (v == null ? v : JSON.parse(JSON.stringify(v)));
	const get = (row: Row, path: string) => path.split('.').reduce<any>((o, k) => (o == null ? undefined : o[k]), row);
	function matchVal(v: unknown, cond: any): boolean {
		if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
			return Object.entries(cond).every(([op, arg]: [string, any]) => {
				switch (op) {
					case '$in':
						return (arg as unknown[]).some((a) => (a === null ? v == null : v === a));
					case '$ne':
						return arg === null ? v != null : v !== arg;
					case '$regex':
						return new RegExp(arg, cond.$options ?? '').test(String(v ?? ''));
					case '$options':
						return true;
					case '$exists':
						return arg ? v !== undefined : v === undefined;
					default:
						throw new Error(`fake: no ${op}`);
				}
			});
		}
		if (cond === null) return v == null;
		return v === cond;
	}
	function matches(row: Row, filter: Record<string, any> = {}): boolean {
		return Object.entries(filter).every(([k, c]) => (k === '$or' ? (c as Row[]).some((f) => matches(row, f)) : matchVal(get(row, k), c)));
	}
	function model(rows: Row[]) {
		const q = (result: () => unknown) => {
			const chain: any = { select: () => chain, sort: () => chain, lean: async () => clone(result()) };
			return chain;
		};
		return {
			rows,
			find: (f: Row = {}) => q(() => rows.filter((r) => matches(r, f))),
			findOne: (f: Row = {}) => q(() => rows.find((r) => matches(r, f)) ?? null),
			findById: (id: string) => q(() => rows.find((r) => r._id === id) ?? null),
			create: async (doc: Row) => {
				rows.push({ archivedAt: null, ...clone(doc) });
				return doc;
			},
			updateOne: async (f: Row, u: Row) => {
				const r = rows.find((x) => matches(x, f));
				if (r) Object.assign(r, clone(u.$set ?? {}));
				return { modifiedCount: r ? 1 : 0 };
			},
			updateMany: async () => ({ modifiedCount: 0 }),
			deleteMany: async (f: Row) => {
				for (let i = rows.length - 1; i >= 0; i--) if (matches(rows[i], f)) rows.splice(i, 1);
			},
			exists: async (f: Row) => rows.some((r) => matches(r, f))
		};
	}
	const SET1 = { _id: 's1', number: 1, name: 'Robot 3 B07 Set', opentron: { robotId: 'b07' }, armPi: { deviceId: 'robot-arm-pi' } };
	const SET2 = { _id: 's2', number: 2, name: 'Robot 4 Set', opentron: { robotId: 'b14' }, armPi: { deviceId: 'arm-pi-2' } };
	const state = {
		poses: [] as Row[],
		moveSets: [] as Row[],
		sequences: [] as Row[],
		trash: [] as Row[],
		sets: [SET1, SET2] as Row[],
		n: 0
	};
	const models = {
		RobotArmPose: model(state.poses),
		RobotArmMoveSet: model(state.moveSets),
		RobotArmSequence: model(state.sequences),
		RobotArmPoseCalibration: model([]),
		RobotArmRun: model([])
	};
	const servos = [1, 2, 3, 4, 5, 6].map((id) => ({ id, position: 2000, temperature: 30, torque: true }));
	const startReplay = vi.fn(async (..._a: unknown[]) => ({ run_id: 'run-1' }));
	const clients = new Map<string, any>();
	function client(tag: string) {
		if (!clients.has(tag))
			clients.set(tag, {
				tag,
				getActive: async () => ({ active: null }),
				listServosRetry: async () => servos,
				gpioStatus: async () => ({ replay_fire: true, replay_gains: true, pins: {} }),
				conveyorStatus: async () => ({ replay_fire: true }),
				startReplay: (...a: unknown[]) => startReplay(tag, ...a)
			});
		return clients.get(tag);
	}
	const armClientFor = vi.fn((set?: Row | null) => client(set === undefined ? 'default' : set === null ? 'env' : String(set._id)));
	const claimArmMotion = vi.fn(async (_c: Row) => {});
	const releaseArmMotion = vi.fn(async (..._a: unknown[]) => {});
	const writePreviewRecording = vi.fn(async (_arm: Row, ..._rest: unknown[]) => '/recordings/animate-preview.jsonl');
	const auditCreate = vi.fn(async (d: Row) => d);
	return { state, models, matches, armClientFor, claimArmMotion, releaseArmMotion, writePreviewRecording, startReplay, auditCreate, SET1, SET2, clients };
});

vi.mock('$lib/server/db', () => ({
	connectDB: async () => {},
	AuditLog: { create: h.auditCreate },
	generateId: () => `id${++h.state.n}`
}));
vi.mock('$lib/server/db/models', () => h.models);
vi.mock('./robot-arm-set', () => ({
	getRobotArmSet: async (ref: { setId?: string } = {}) => (ref.setId ? (h.state.sets.find((s) => s._id === ref.setId) ?? null) : h.SET1),
	setStamp: async () => ({ setId: 's1' }),
	listRobotArmSets: async () => h.state.sets,
	selectedRobotArmSet: async () => h.SET1
}));
vi.mock('./robot-arm-client', () => ({ armClientFor: h.armClientFor, robotArm: h.armClientFor(undefined), recordingStem: (s: string) => s.replace(/\.jsonl$/, '') }));
vi.mock('./robot-arm-preview', () => ({ writePreviewRecording: h.writePreviewRecording, PreviewWriteError: class extends Error {} }));
vi.mock('./robot-arm-motion', () => ({ claimArmMotion: h.claimArmMotion, releaseArmMotion: h.releaseArmMotion, ArmMotionBusy: class extends Error {} }));
vi.mock('./robot-arm-move-log', () => ({ withPlayRecording: (_p: unknown, fn: () => unknown) => fn() }));
vi.mock('./robot-arm-arrival', () => ({ logPlayArrivalLater: () => {}, logPoseSave: () => {} }));
vi.mock('./robot-arm-gpio-events', () => ({ syncGpioEvents: async () => null }));
vi.mock('$lib/server/robot-arm-archive', () => ({
	listArchived: async (kind: string, filter: Row = {}) => h.state.trash.filter((e) => e.kind === kind && h.matches(e, filter)),
	archiveToR2: vi.fn(async () => ({})),
	restoreFromR2: vi.fn(async () => ({})),
	purgeNow: vi.fn(async () => null),
	whoUses: async () => [],
	ArchiveError: class extends Error {}
}));

import { ownsUnstampedRows, rowInSet, teachScopeOf } from './robot-arm-teach-scope';
import {
	createMoveSet,
	createPose,
	createSequence,
	duplicateMoveSet,
	getMoveSet,
	listMoveSets,
	listPoses,
	listSequences,
	playMoveSet,
	setPosePositions,
	updateMoveSet
} from './robot-arm-animation';
import { freeImportName, importChoices, importMoveSet } from './robot-arm-teach-import';

const { SET1, SET2, state } = h;
const SET3 = { _id: 's3', number: 3, name: 'Robot 5 Set', opentron: { robotId: 'r04' }, armPi: { deviceId: 'arm-pi-3' } };
const user = { _id: 'u1', username: 'tester' };

function seed() {
	state.poses.splice(0);
	state.moveSets.splice(0);
	state.sequences.splice(0);
	state.trash.splice(0);
	state.sets.splice(0, state.sets.length, SET1, SET2);
	// Before Step 6: no setId (Set 1's).
	state.poses.push({ _id: 'pLegacyA', name: 'Home', positions: [1, 2, 3, 4, 5, 6], basis: 'goal', notes: 'legacy', archivedAt: null });
	state.poses.push({ _id: 'pLegacyB', name: 'Grab', positions: [6, 5, 4, 3, 2, 1], basis: 'reading', notes: null, archivedAt: null });
	state.moveSets.push({
		_id: 'msLegacy',
		name: 'Grab Cart',
		notes: 'from B07',
		rateHz: 30,
		archivedAt: null,
		keyframes: [
			{ poseId: 'pLegacyA', holdS: 0.5, durationS: 1, easing: 'ease' },
			{ poseId: '', holdS: 0.2, durationS: 0, easing: 'linear', fire: { solenoid: 'A', pulseMs: 100 } },
			{ poseId: 'pLegacyB', holdS: 0, durationS: 2, easing: 'linear', offsets: [0, 10, 0, 0, 0, 0] },
			{ poseId: 'pLegacyA', holdS: 1, durationS: 1, easing: 'ease' }
		],
		lastPlay: { at: new Date().toISOString(), runId: 'old-run' }
	});
	state.sequences.push({ _id: 'seqLegacy', name: 'Legacy Seq', items: [{ moveSetId: 'msLegacy', joinDurationS: null, joinEasing: 'ease' }], archivedAt: null });
	// Set 1, stamped after Step 6.
	state.moveSets.push({ _id: 'msS1', setId: 's1', name: 'Withdraw', keyframes: [], rateHz: 30, archivedAt: null });
	// Set 2's own.
	state.poses.push({ _id: 'pS2', setId: 's2', name: 'Park', positions: [9, 9, 9, 9, 9, 9], basis: 'goal', archivedAt: null });
	state.moveSets.push({ _id: 'msS2', setId: 's2', name: 'Park Arm', keyframes: [{ poseId: 'pS2', holdS: 0, durationS: 1, easing: 'ease' }], rateHz: 30, archivedAt: null });
	// The trash: one from before Step 6 (no meta.setId), one of Set 2's.
	state.trash.push({ kind: 'move_set', itemId: 'msTrashLegacy', name: 'Old Legacy', meta: {}, archivedAt: new Date().toISOString() });
	state.trash.push({ kind: 'move_set', itemId: 'msTrashS2', name: 'Old Set 2', meta: { setId: 's2' }, archivedAt: new Date().toISOString() });
}

beforeEach(() => {
	seed();
	h.armClientFor.mockClear();
	h.claimArmMotion.mockClear();
	h.releaseArmMotion.mockClear();
	h.writePreviewRecording.mockClear();
	h.startReplay.mockClear();
	h.auditCreate.mockClear();
});

describe('teachScopeOf', () => {
	it('Set 1 reads its own rows and the rows without setId', () => {
		const s = teachScopeOf(SET1, null);
		expect(s.filter).toEqual({ setId: { $in: ['s1', null] } });
		expect(s.archiveFilter).toEqual({ 'meta.setId': { $in: ['s1', null] } });
		expect(s.stamp).toEqual({ setId: 's1' });
	});

	it('Set N reads only its own rows', () => {
		const s = teachScopeOf(SET2, 's1');
		expect(s.filter).toEqual({ setId: 's2' });
		expect(s.archiveFilter).toEqual({ 'meta.setId': 's2' });
		expect(s.stamp).toEqual({ setId: 's2' });
	});

	it('no Set row: every row, nothing stamped; a caller without a Set: every row, the default Set stamped', () => {
		expect(teachScopeOf(null, 's1')).toMatchObject({ filter: {}, archiveFilter: {}, stamp: {} });
		expect(teachScopeOf(undefined, 's1')).toMatchObject({ filter: {}, archiveFilter: {}, stamp: { setId: 's1' } });
	});

	it('rowInSet and ownsUnstampedRows follow the same rule', () => {
		expect(ownsUnstampedRows(SET1)).toBe(true);
		expect(ownsUnstampedRows(SET2)).toBe(false);
		expect(rowInSet({}, SET1)).toBe(true);
		expect(rowInSet({}, SET2)).toBe(false);
		expect(rowInSet({ setId: 's2' }, SET2)).toBe(true);
		expect(rowInSet({ setId: 's2' }, SET1)).toBe(false);
		expect(rowInSet({ setId: 's2' }, null)).toBe(true);
	});
});

describe('reads per Set', () => {
	it('Set 1 sees the legacy rows and its own stamped rows, never Set 2s', async () => {
		const ids = (await listMoveSets(SET1)).map((m) => m._id).sort();
		expect(ids).toEqual(['msLegacy', 'msS1', 'msTrashLegacy']);
		expect((await listPoses(SET1)).map((p) => p._id).sort()).toEqual(['pLegacyA', 'pLegacyB']);
		expect((await listSequences(SET1)).map((s) => s._id)).toEqual(['seqLegacy']);
	});

	it('Set 2 sees only its own rows and its own trash', async () => {
		expect((await listMoveSets(SET2)).map((m) => m._id).sort()).toEqual(['msS2', 'msTrashS2']);
		expect((await listPoses(SET2)).map((p) => p._id)).toEqual(['pS2']);
		expect(await listSequences(SET2)).toEqual([]);
	});

	it('a caller without a Set still sees every row, as before', async () => {
		expect((await listMoveSets()).length).toBe(5);
	});

	it('another Set\'s move set is not found by id', async () => {
		expect(await getMoveSet('msLegacy', SET2)).toBeNull();
		expect(await getMoveSet('msS2', SET1)).toBeNull();
		expect((await getMoveSet('msLegacy', SET1))?.name).toBe('Grab Cart');
		expect((await getMoveSet('msS2'))?.name).toBe('Park Arm');
	});
});

describe('writes are stamped with the picked Set', () => {
	it('new move sets, sequences and poses carry the Set', async () => {
		const m = await createMoveSet(user, { name: 'Two Step' }, SET2);
		const q = await createSequence(user, { name: 'Two Seq' }, SET2);
		const p = await createPose(user, { name: 'Lift', positions: [100, 200, 300, 400, 500, 600] }, SET1);
		expect(state.moveSets.find((r) => r._id === m._id)?.setId).toBe('s2');
		expect(state.sequences.find((r) => r._id === q._id)?.setId).toBe('s2');
		expect(state.poses.find((r) => r._id === p._id)?.setId).toBe('s1');
	});

	it('a caller without a Set stamps the default Set', async () => {
		const m = await createMoveSet(user, { name: 'Default' });
		expect(state.moveSets.find((r) => r._id === m._id)?.setId).toBe('s1');
	});

	it('pose names are unique per Set', async () => {
		await expect(createPose(user, { name: 'Home', positions: [1, 1, 1, 1, 1, 1] }, SET2)).resolves.toMatchObject({ name: 'Home' });
		await expect(createPose(user, { name: 'Home', positions: [1, 1, 1, 1, 1, 1] }, SET2)).rejects.toThrow(/already exists/);
		await expect(createPose(user, { name: 'Home', positions: [1, 1, 1, 1, 1, 1] }, SET1)).rejects.toThrow(/already exists/);
	});

	it('a move set cannot use another Set\'s pose', async () => {
		await expect(updateMoveSet(user, 'msS2', { name: 'Park Arm', keyframes: [{ poseId: 'pLegacyA', holdS: 0, durationS: 1, easing: 'ease' }] }, SET2)).rejects.toThrow(/no longer exists/);
	});

	it('Duplicate stays on the Set', async () => {
		const d = await duplicateMoveSet(user, 'msLegacy', SET1);
		expect(state.moveSets.find((r) => r._id === d._id)?.setId).toBe('s1');
		await expect(duplicateMoveSet(user, 'msLegacy', SET2)).rejects.toThrow(/not found/);
	});
});

describe('playing drives the picked Set\'s arm under its lease', () => {
	it('Set 2: its client, its lease, its replay', async () => {
		const r = await playMoveSet(user, 'msS2', SET2);
		expect(r.runId).toBe('run-1');
		expect(h.armClientFor).toHaveBeenCalledWith(SET2);
		expect(h.armClientFor.mock.calls.every(([s]) => s === SET2)).toBe(true);
		expect(h.claimArmMotion).toHaveBeenCalledTimes(1);
		expect(h.claimArmMotion.mock.calls[0][0].set).toBe(SET2);
		expect(h.releaseArmMotion.mock.calls[0][2]).toBe(SET2);
		expect(h.writePreviewRecording.mock.calls[0][0].tag).toBe('s2');
		expect(h.startReplay.mock.calls[0][0]).toBe('s2');
	});

	it('Set 1 plays its legacy move set on its own arm', async () => {
		await playMoveSet(user, 'msLegacy', SET1);
		expect(h.claimArmMotion.mock.calls[0][0].set).toBe(SET1);
		expect(h.startReplay.mock.calls[0][0]).toBe('s1');
	});

	it('Set 2 never plays a Set 1 move set', async () => {
		await expect(playMoveSet(user, 'msLegacy', SET2)).rejects.toThrow(/not found/);
		expect(h.claimArmMotion).not.toHaveBeenCalled();
		expect(h.startReplay).not.toHaveBeenCalled();
	});
});

describe('Import From Another Set', () => {
	it('offers nothing with one Set', async () => {
		state.sets.splice(1);
		expect(await importChoices(SET1, [SET1])).toEqual([]);
		expect(await importChoices(null, [])).toEqual([]);
	});

	it('offers the other Sets\' live move sets', async () => {
		const c = await importChoices(SET2, [SET1, SET2]);
		expect(c).toEqual([{ setId: 's1', setName: 'Robot 3 B07 Set', moveSets: expect.arrayContaining([{ _id: 'msLegacy', name: 'Grab Cart' }, { _id: 'msS1', name: 'Withdraw' }]) }]);
		expect(c[0].moveSets).toHaveLength(2);
	});

	it('copies the move set and its poses into the picked Set, linked to nothing', async () => {
		const r = await importMoveSet(user, { fromSetId: 's1', moveSetId: 'msLegacy' }, SET2);
		const copy = state.moveSets.find((m) => m._id === r.moveSet._id)!;
		expect(copy.setId).toBe('s2');
		expect(copy.name).toBe('Grab Cart');
		expect(copy.notes).toBe('from B07');
		expect(copy.lastPlay).toBeUndefined();
		// Two poses, each copied once, both on Set 2.
		expect(r.poses).toHaveLength(2);
		const newIds = r.poses.map((p) => p.to);
		for (const id of newIds) expect(state.poses.find((p) => p._id === id)?.setId).toBe('s2');
		// Steps keep their order, timing, offsets and fire step; the poses are the copies.
		expect(copy.keyframes.map((k: Row) => k.poseId)).toEqual([r.poses[0].to, '', r.poses[1].to, r.poses[0].to]);
		expect(copy.keyframes[1].fire).toEqual({ solenoid: 'A', pulseMs: 100 });
		expect(copy.keyframes[2].offsets).toEqual([0, 10, 0, 0, 0, 0]);
		expect(state.poses.find((p) => p._id === r.poses[0].to)?.positions).toEqual([1, 2, 3, 4, 5, 6]);
		// The source is untouched.
		expect(state.moveSets.find((m) => m._id === 'msLegacy')?.keyframes[0].poseId).toBe('pLegacyA');
		expect(state.moveSets.find((m) => m._id === 'msLegacy')?.setId).toBeUndefined();
		// Set 2 sees it; Set 1 does not.
		expect((await listMoveSets(SET2)).some((m) => m._id === copy._id)).toBe(true);
		expect((await listMoveSets(SET1)).some((m) => m._id === copy._id)).toBe(false);
	});

	it('editing the copy leaves the source alone', async () => {
		const r = await importMoveSet(user, { fromSetId: 's1', moveSetId: 'msLegacy' }, SET2);
		await setPosePositions(user, r.poses[0].to, [7, 7, 7, 7, 7, 7], SET2);
		expect(state.poses.find((p) => p._id === 'pLegacyA')?.positions).toEqual([1, 2, 3, 4, 5, 6]);
		// And the source pose cannot be edited from Set 2.
		await expect(setPosePositions(user, 'pLegacyA', [7, 7, 7, 7, 7, 7], SET2)).rejects.toThrow(/not found/);
	});

	it('takes free names on the picked Set', async () => {
		state.poses.push({ _id: 'pS2Home', setId: 's2', name: 'Home', positions: [0, 0, 0, 0, 0, 0], archivedAt: null });
		state.moveSets.push({ _id: 'msS2Grab', setId: 's2', name: 'Grab Cart', keyframes: [], archivedAt: null });
		const r = await importMoveSet(user, { fromSetId: 's1', moveSetId: 'msLegacy' }, SET2);
		expect(r.moveSet.name).toBe('Grab Cart Copy');
		expect(r.poses.map((p) => p.name)).toEqual(['Home Copy', 'Grab']);
	});

	it('is audited and never plays', async () => {
		await importMoveSet(user, { fromSetId: 's1', moveSetId: 'msLegacy' }, SET2);
		const actions = h.auditCreate.mock.calls.map(([d]) => d.action);
		expect(actions).toContain('robot_arm.animate.move_set_import');
		expect(actions.filter((a) => a === 'robot_arm.animate.pose_import')).toHaveLength(2);
		expect(h.armClientFor).not.toHaveBeenCalled();
		expect(h.claimArmMotion).not.toHaveBeenCalled();
		expect(h.startReplay).not.toHaveBeenCalled();
	});

	it('refuses a missing Set, the same Set, another Set\'s id and no Set row', async () => {
		await expect(importMoveSet(user, { fromSetId: 's2', moveSetId: 'msS2' }, SET2)).rejects.toThrow(/already on this Set/);
		await expect(importMoveSet(user, { fromSetId: 'nope', moveSetId: 'msS2' }, SET1)).rejects.toThrow(/Set not found/);
		// msS2 belongs to Set 2, so asking for it from Set 1 finds nothing.
		state.sets.push(SET3);
		await expect(importMoveSet(user, { fromSetId: 's1', moveSetId: 'msS2' }, SET3)).rejects.toThrow(/Move set not found/);
		await expect(importMoveSet(user, { fromSetId: 's1', moveSetId: 'msLegacy' }, null)).rejects.toThrow(/No Robot Arm Set/);
	});

	it('freeImportName keeps the name when free', () => {
		const taken = new Set(['home', 'home copy']);
		expect(freeImportName('Park', taken)).toBe('Park');
		expect(freeImportName('Home', taken)).toBe('Home Copy 2');
		expect(taken.has('park')).toBe(true);
	});
});

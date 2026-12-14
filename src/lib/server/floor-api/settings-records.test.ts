/**
 * Floor Write API wave 2 (2026-12-11): the settings and records permissions.
 * Validation (strict at every depth, the model's own types), history on update,
 * archive never deletes, idempotent inserts, and the lint over the shared
 * record-permission files.
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { FakeModel } from './__tests__/fake-model';
import { createHelpers } from './helpers';
import { getPermission, permissionNames } from './registry';
import { recordPermissions, pushUpdate, pushedOnto } from './record-permissions';
import { settablePaths } from './mongoose-zod';
import { forbiddenIn } from './forbidden-calls.test';
import { calibrationSettings } from './permissions/calibration';
import type { FloorPermission } from './define';
import { RobotArmPose } from '../db/models/robot-arm-pose';
import { RobotArmTagCalibration } from '../db/models/robot-arm-tag-calibration';
import { RobotArmRecordingCleanup } from '../db/models/robot-arm-recording-cleanup';
import { RobotArmArchiveEntry as MockedEntry } from '../db/models/robot-arm-archive-entry';

vi.mock('../db/models/robot-arm-archive-entry', async (orig) => {
	const real = (await orig()) as { RobotArmArchiveEntry: { schema: unknown } };
	const { FakeModel } = await import('./__tests__/fake-model');
	return { RobotArmArchiveEntry: Object.assign(new FakeModel('robot_arm_archive_entries'), { schema: real.RobotArmArchiveEntry.schema }) };
});

const NOW = new Date('2026-12-11T15:00:00Z');

function harness(permission: string) {
	const History = new FakeModel('floor_api_history');
	const Audit = new FakeModel('audit_log');
	const helpers = createHelpers({
		session: 's',
		device: 'imac',
		actor: { verified: true, userId: 'u1', username: 'alice' },
		requestId: 'req-0123456789',
		permission,
		operators: [],
		now: NOW,
		AuditLog: Audit,
		History
	});
	return { helpers, History, Audit };
}

/** Runs a permission the way handle.ts does: data through its schema, then the handler. */
async function run(p: FloorPermission, body: { target?: { id: string }; data: unknown }) {
	const parsed = p.schema.safeParse(body.data);
	if (!parsed.success) throw new Error(`invalid: ${parsed.error.issues.map((i) => i.path.join('.') + ' ' + i.message).join('; ')}`);
	const h = harness(p.name);
	const result = await p.handler({ device: { id: 'imac', name: 'Lab iMac' }, actor: { verified: true, userId: 'u1', username: 'alice' }, target: body.target ?? null, data: parsed.data, requestId: 'req-0123456789', permission: p.name, now: NOW, helpers: h.helpers });
	return { result, ...h };
}

/** A kind's permissions over a fake collection with the real model's schema. */
function fakeKind(model: { schema: any }, collection: string, spec: Partial<Parameters<typeof recordPermissions>[0]> = {}) {
	const Fake = Object.assign(new FakeModel(collection), { schema: model.schema });
	const perms = recordPermissions({ group: 'settings', noun: 'Thing', model: Fake, schema: model.schema, create: {}, update: {}, save: {}, archive: {}, ...spec });
	const by = (v: string) => perms.find((p) => p.name.startsWith(`${spec.group ?? 'settings'}.${v}`))!;
	return { Fake, by };
}

describe('the wave 2 permissions are registered', () => {
	const expected = [
		'settings.createPose',
		'settings.updatePose',
		'settings.archivePose',
		'settings.createMoveSet',
		'settings.updateMoveSet',
		'settings.archiveMoveSet',
		'settings.createSequence',
		'settings.updateSequence',
		'settings.archiveSequence',
		'settings.createTag',
		'settings.updateTag',
		'settings.archiveTag',
		'settings.createTagCalibration',
		'settings.updateTagCalibration',
		'settings.archiveTagCalibration',
		'settings.saveHome',
		'settings.createPoseCalibration',
		'settings.updatePoseCalibration',
		'settings.archivePoseCalibration',
		'settings.saveWaxFillCalibration',
		'settings.createScannerPositionSet',
		'settings.updateScannerPositionSet',
		'settings.createTipCalibratorFixture',
		'settings.updateTipCalibratorFixture',
		'settings.createLabwareOffset',
		'settings.updateLabwareOffset',
		'settings.createArmLineLabwareOffset',
		'settings.updateArmLineLabwareOffset',
		'settings.saveWaxFillSettings',
		'settings.createCameraPreset',
		'settings.updateCameraPreset',
		'settings.archiveCameraPreset',
		'records.createCleanup',
		'records.updateCleanup',
		'records.archiveCleanup',
		'records.createDeletedRecording',
		'records.updateDeletedRecording',
		'records.createTestRun',
		'records.createArchiveEntry',
		// Wave 3 foundation: Restore from the R2 trash, in place.
		'settings.restorePose',
		'settings.restoreMoveSet',
		'settings.restoreSequence',
		'settings.restorePoseCalibration'
	];

	it('every one is in the registry, in its group', () => {
		const names = permissionNames();
		for (const n of expected) expect(names, n).toContain(n);
		// Wave 3 Area 2's settings.* live in permissions/calibration.ts (calibration-scanner.test.ts).
		const wave3 = new Set(calibrationSettings.map((p) => p.name));
		for (const n of names.filter((x) => /^(settings|records)\./.test(x) && !wave3.has(x))) expect(expected, n).toContain(n);
	});

	it('only pure records of something done are queueable', () => {
		const queueable = expected.filter((n) => getPermission(n)!.queueable);
		expect(queueable.sort()).toEqual(['records.createDeletedRecording', 'records.createTestRun']);
	});

	it('updates and archives name their record; creates do not', () => {
		for (const n of expected) {
			const p = getPermission(n)!;
			expect(p.target, n).toBe(/\.create/.test(n) ? 'none' : 'required');
			expect(p.operators, n).toEqual([]);
		}
	});

	it('the shared record-permission files pass the floor-api lint', () => {
		for (const f of ['./record-permissions.ts', './mongoose-zod.ts']) expect(forbiddenIn(readFileSync(fileURLToPath(new URL(f, import.meta.url)), 'utf8')), f).toEqual([]);
	});
});

describe('validation: strict at every depth, the model types', () => {
	const create = getPermission('settings.createPose')!;
	const update = getPermission('settings.updatePose')!;
	const ok = { id: 'pose1', doc: { name: 'Grab', positions: [1, 2, 3, 4, 5, 6], basis: 'goal', notes: null, createdBy: { _id: 'u1', username: 'alice' }, setId: 'set2' } };

	it('a well-formed pose passes', () => {
		expect(create.schema.safeParse(ok).success).toBe(true);
	});

	it('an unknown key is refused at the top, in data, and inside a nested object', () => {
		expect(create.schema.safeParse({ ...ok, filter: {} }).success).toBe(false);
		expect(create.schema.safeParse({ ...ok, doc: { ...ok.doc, extra: 1 } }).success).toBe(false);
		expect(create.schema.safeParse({ ...ok, doc: { ...ok.doc, createdBy: { _id: 'u1', username: 'a', role: 'admin' } } }).success).toBe(false);
	});

	it('wrong types, a bad enum and a filter as id are refused', () => {
		expect(create.schema.safeParse({ ...ok, doc: { ...ok.doc, positions: ['1'] } }).success).toBe(false);
		expect(create.schema.safeParse({ ...ok, doc: { ...ok.doc, basis: 'guess' } }).success).toBe(false);
		expect(create.schema.safeParse({ ...ok, id: { $ne: null } }).success).toBe(false);
		expect(create.schema.safeParse({ ...ok, id: 'a b' }).success).toBe(false);
	});

	it('archive fields, timestamps, _id and another group’s stamps can never be written', () => {
		for (const k of ['archivedAt', 'archivedBy', '_id', 'createdAt', 'updatedAt', 'lastPlay', 'lastPlay.settledAt']) {
			expect(update.schema.safeParse({ set: { [k]: null } }).success, k).toBe(false);
		}
		expect(create.schema.safeParse({ ...ok, doc: { ...ok.doc, archivedAt: null } }).success).toBe(false);
		expect(getPermission('settings.updateTagCalibration')!.schema.safeParse({ set: { lastCheck: {} } }).success).toBe(false);
		expect(getPermission('settings.updateTagCalibration')!.schema.safeParse({ set: { homeStopRunId: 'r' } }).success).toBe(false);
	});

	it('dotted paths into nested objects set one field; a path and one inside it together are refused', () => {
		const u = getPermission('settings.updateTagCalibration')!;
		expect(u.schema.safeParse({ set: { 'homing.baseRangeSteps': 120 } }).success).toBe(true);
		expect(u.schema.safeParse({ set: { homing: { baseRangeSteps: 1 }, 'homing.gripperOpenSteps': 2 } }).success).toBe(false);
		expect(u.schema.safeParse({ set: { 'homing.nope': 1 } }).success).toBe(false);
		expect(settablePaths(RobotArmTagCalibration.schema)).toContain('tolerances.positionMm');
	});

	it('dates travel as ISO strings and arrive as Dates; a bad one is refused', () => {
		const c = getPermission('settings.createTagCalibration')!;
		const r = c.schema.safeParse({ id: 'tc1', doc: { cameraName: 'top', capturedAt: '2026-12-11T15:00:00.000Z', frameWidth: 640, frameHeight: 480 } });
		expect(r.success).toBe(true);
		expect((r.data as any).doc.capturedAt).toBeInstanceOf(Date);
		expect(c.schema.safeParse({ id: 'tc1', doc: { cameraName: 'top', capturedAt: 'yesterday' } }).success).toBe(false);
	});

	it('maps take plain keys and numbers only; subdocument arrays are strict', () => {
		const c = getPermission('settings.createPoseCalibration')!;
		expect(c.schema.safeParse({ id: 'pc1', doc: { jointSteps: { '1': 2048 } } }).success).toBe(true);
		expect(c.schema.safeParse({ id: 'pc1', doc: { jointSteps: { $where: 1 } } }).success).toBe(false);
		expect(c.schema.safeParse({ id: 'pc1', doc: { jointSteps: { '1': 'x' } } }).success).toBe(false);
		expect(c.schema.safeParse({ id: 'pc1', doc: { servos: [{ sid: 1, steps: 2, hack: true }] } }).success).toBe(false);
	});

	it('push takes only array fields, with elements of the array’s type', () => {
		const u = getPermission('settings.updateSequence')!;
		expect(u.schema.safeParse({ push: { savedAs: { each: [{ name: 'seq', at: NOW.toISOString(), frames: 10, durationS: 1 }] } } }).success).toBe(true);
		expect(u.schema.safeParse({ push: { name: { each: ['x'] } } }).success).toBe(false);
		expect(u.schema.safeParse({ push: { savedAs: { each: [{ name: 'seq', bogus: 1 }] } } }).success).toBe(false);
		expect(u.schema.safeParse({ push: { savedAs: { each: [] } } }).success).toBe(false);
	});

	it('pushUpdate and pushedOnto', () => {
		expect(pushUpdate({ history: { each: [1], position: 0, slice: 10 } })).toEqual({ history: { $each: [1], $position: 0, $slice: 10 } });
		expect(pushUpdate({})).toBeNull();
		expect(pushedOnto({ each: [1, 2, 3], slice: -2 })).toEqual([2, 3]);
		expect(pushedOnto({ each: [1, 2, 3], position: 0, slice: 2 })).toEqual([1, 2]);
	});
});

describe('handlers', () => {
	it('create inserts once with the id the floor picked', async () => {
		const { Fake, by } = fakeKind(RobotArmPose, 'robot_arm_poses');
		const body = { data: { id: 'p1', doc: { name: 'Grab', positions: [1, 2, 3, 4, 5, 6] } } };
		expect((await run(by('create'), body)).result).toEqual({ id: 'p1', inserted: true });
		expect((await run(by('create'), { data: { id: 'p1', doc: { name: 'Other', positions: [0] } } })).result).toEqual({ id: 'p1', inserted: false });
		expect(Fake.docs.get('p1')).toMatchObject({ _id: 'p1', name: 'Grab' });
		expect(Fake.docs.size).toBe(1);
	});

	it('update changes one record by id and keeps the prior values in history', async () => {
		const { Fake, by } = fakeKind(RobotArmPose, 'robot_arm_poses');
		Fake.docs.set('p1', { _id: 'p1', name: 'Grab', positions: [1, 2], notes: null });
		const { result, History } = await run(by('update'), { target: { id: 'p1' }, data: { set: { name: 'Grab 2', positions: [3, 4] } } });
		expect(result).toEqual({ id: 'p1', changed: true });
		expect(Fake.docs.get('p1')).toMatchObject({ name: 'Grab 2', positions: [3, 4] });
		expect(History.rows()[0]).toMatchObject({ collection: 'robot_arm_poses', docId: 'p1', op: 'update', before: { name: 'Grab', positions: [1, 2] }, after: { name: 'Grab 2', positions: [3, 4] } });
		for (const f of Fake.filters) expect(Object.keys(f)).toEqual(['_id']);
	});

	it('an empty update is refused; an archived record is refused', async () => {
		const { Fake, by } = fakeKind(RobotArmPose, 'robot_arm_poses');
		Fake.docs.set('p1', { _id: 'p1', name: 'Grab', archivedAt: NOW });
		await expect(run(by('update'), { target: { id: 'p1' }, data: {} })).rejects.toMatchObject({ status: 400 });
		await expect(run(by('update'), { target: { id: 'p1' }, data: { set: { name: 'x' } } })).rejects.toMatchObject({ status: 409 });
	});

	it('archive never deletes: the record stays, stamped, with the prior state in history', async () => {
		const { Fake, by } = fakeKind(RobotArmPose, 'robot_arm_poses');
		Fake.docs.set('p1', { _id: 'p1', name: 'Grab' });
		const first = await run(by('archive'), { target: { id: 'p1' }, data: {} });
		expect(first.result).toEqual({ id: 'p1', archived: true });
		expect(Fake.docs.get('p1')).toMatchObject({ name: 'Grab', archivedBy: { _id: 'u1', username: 'alice' } });
		expect(first.History.rows()[0]).toMatchObject({ op: 'archive', before: { archivedAt: null } });
		expect((await run(by('archive'), { target: { id: 'p1' }, data: {} })).result).toEqual({ id: 'p1', archived: false });
		expect(Fake.ops.some((o) => /delete|remove/i.test(o))).toBe(false);
	});

	it('archive with a status retires it first (readers that filter by status stop seeing it)', async () => {
		const { Fake, by } = fakeKind(RobotArmRecordingCleanup, 'robot_arm_recording_cleanups', { group: 'records', archive: { statuses: ['archived'] } });
		Fake.docs.set('c1', { _id: 'c1', status: 'draft' });
		const { History } = await run(by('archive'), { target: { id: 'c1' }, data: { status: 'archived' } });
		expect(Fake.docs.get('c1')).toMatchObject({ status: 'archived', archivedBy: { _id: 'u1' } });
		expect(History.rows().map((r) => r.op)).toEqual(['update', 'archive']);
		expect(by('archive').schema.safeParse({ status: 'deleted' }).success).toBe(false);
	});

	it('save updates a fixed-id record when it is there, and inserts it once when it is not', async () => {
		const { Fake, by } = fakeKind(RobotArmPose, 'robot_arm_poses');
		const a = await run(by('save'), { target: { id: 'home' }, data: { set: { name: 'Home', positions: [1, 2, 3, 4, 5] } } });
		expect(a.result).toEqual({ id: 'home', changed: true, created: true });
		expect(Fake.docs.get('home')).toMatchObject({ name: 'Home', positions: [1, 2, 3, 4, 5] });
		const b = await run(by('save'), { target: { id: 'home' }, data: { set: { positions: [9, 9, 9, 9, 9] } } });
		expect(b.result).toEqual({ id: 'home', changed: true, created: false });
		expect(b.History.rows()[0]).toMatchObject({ before: { positions: [1, 2, 3, 4, 5] }, after: { positions: [9, 9, 9, 9, 9] } });
	});

	it('records.createArchiveEntry inserts the trash row once and stamps it as the user, 30 days to expiry', async () => {
		const Entry = MockedEntry as unknown as FakeModel;
		const p = getPermission('records.createArchiveEntry')!;
		const body = { data: { id: 'e1', doc: { kind: 'pose', itemId: 'p1', name: 'Grab', r2Key: 'robot-arm/archive/pose/p1-e1.json', sizeBytes: 10, meta: { basis: 'goal' } } } };
		const { result } = await run(p, body);
		expect(result).toMatchObject({ id: 'e1', inserted: true, stamped: true });
		expect(Entry.docs.get('e1')).toMatchObject({ kind: 'pose', itemId: 'p1', archivedBy: { _id: 'u1', username: 'alice' }, expiresAt: new Date(NOW.getTime() + 30 * 86_400_000).toISOString() });
		expect((await run(p, body)).result).toMatchObject({ inserted: false, stamped: false });
		expect(Entry.docs.size).toBe(1);
		expect(p.schema.safeParse({ id: 'e2', doc: { ...body.data.doc, expiresAt: NOW.toISOString() } }).success).toBe(false);
		expect(p.schema.safeParse({ id: 'e2', doc: { ...body.data.doc, purgedAt: NOW.toISOString() } }).success).toBe(false);
		await expect(run(p, { data: { id: 'e3', doc: { kind: 'pose' } } })).rejects.toMatchObject({ status: 400 });
	});
});

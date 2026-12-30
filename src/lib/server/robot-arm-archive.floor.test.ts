/**
 * Teach Delete on the floor (Floor Write API wave 2, 2026-12-11): the R2 copy is
 * made as before, then the trash row, the pose's camera references and the pose
 * itself go through the API, archived in place. Nothing is deleted from Mongo.
 * Off the floor archiveToR2 deletes the item as it always did.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const flags = vi.hoisted(() => ({ floor: false }));
vi.mock('$lib/server/floor/config', () => ({ floorEnabled: () => flags.floor }));

const r2 = vi.hoisted(() => ({ store: new Map<string, Buffer>(), deleted: [] as string[] }));
vi.mock('$lib/server/services/r2', () => ({
	uploadViaWorker: async (b: Buffer, key: string) => void r2.store.set(key, b),
	downloadViaWorker: async (key: string) => r2.store.get(key)!,
	deleteViaWorker: async (key: string) => void r2.deleted.push(key)
}));

const db = vi.hoisted(() => ({ writes: [] as string[], pose: null as Record<string, unknown> | null, refs: [] as Record<string, unknown>[], entries: [] as Record<string, unknown>[] }));
vi.mock('$lib/server/db/connection', () => ({ connectDB: async () => {} }));
vi.mock('$lib/server/db', () => ({ connectDB: async () => {}, AuditLog: { create: async () => void db.writes.push('AuditLog.create') }, generateId: () => 'entry1' }));
vi.mock('$lib/server/db/models', () => {
	// A query that ignores sort/select/limit and answers lean() with the rows.
	const q = <T>(v: () => T): any => ({ lean: async () => v(), select: () => q(v), sort: () => q(v), limit: () => q(v) });
	const model = (name: string, rows: () => Record<string, unknown>[]) => ({
		findById: (id?: string) => q(() => rows().find((r) => id === undefined || r._id === id) ?? null),
		find: () => ({ lean: async () => rows(), select: () => ({ lean: async () => [] }) }),
		findOne: () => ({ lean: async () => null, select: () => ({ lean: async () => null }) }),
		create: async () => void db.writes.push(`${name}.create`),
		updateOne: async () => void db.writes.push(`${name}.updateOne`),
		updateMany: async () => void db.writes.push(`${name}.updateMany`),
		deleteOne: async () => (db.writes.push(`${name}.deleteOne`), { deletedCount: 1 }),
		deleteMany: async () => void db.writes.push(`${name}.deleteMany`)
	});
	return {
		RobotArmPose: model('RobotArmPose', () => (db.pose ? [db.pose] : [])),
		RobotArmPoseCalibration: model('RobotArmPoseCalibration', () => db.refs),
		RobotArmMoveSet: model('RobotArmMoveSet', () => []),
		RobotArmSequence: model('RobotArmSequence', () => []),
		RobotArmArchiveEntry: { ...model('RobotArmArchiveEntry', () => db.entries), find: () => q(() => db.entries) },
		RobotArmCameraPreset: model('RobotArmCameraPreset', () => []),
		RobotArmRecordingCleanup: model('RobotArmRecordingCleanup', () => []),
		RobotArmTagCalibration: model('RobotArmTagCalibration', () => []),
		ArmWaxFillSettings: { findById: () => ({ select: () => ({ lean: async () => null }) }) }
	};
});

const { _setFloorSender, withFloorActor } = await import('$lib/server/floor/api-write');
const { archiveToR2, restoreFromR2, purgeNow } = await import('./robot-arm-archive');

const user = { _id: 'u1', username: 'alice' };
let sent: { permission: string; target?: { id: string }; data: any; queue?: boolean }[] = [];

beforeEach(() => {
	flags.floor = false;
	r2.store.clear();
	r2.deleted = [];
	db.writes = [];
	db.pose = { _id: 'p1', name: 'Grab', positions: [1, 2, 3, 4, 5, 6], basis: 'goal' };
	db.refs = [{ _id: 'ref1', poseId: 'p1', status: 'active' }];
	db.entries = [];
	sent = [];
	_setFloorSender(async (permission, req, opts) => {
		sent.push({ permission, target: req.target, data: req.data, queue: opts.queue });
		if (permission === 'records.createArchiveEntry') return { ok: true, result: { id: 'entry1', inserted: true, stamped: true, expiresAt: '2027-01-10T15:00:00.000Z' } };
		if (/\.archive/.test(permission)) return { ok: true, result: { id: req.target!.id, archived: true } };
		return { ok: true, result: null };
	});
});

const asUser = <T>(fn: () => Promise<T>) => withFloorActor({ sessionId: 'a'.repeat(64), userId: 'u1', username: 'alice' }, fn);

describe('archiveToR2', () => {
	it('off the floor: the item and its references are deleted from Mongo, as before', async () => {
		await archiveToR2(user, 'pose', 'p1', { related: { poseCalibrations: { poseId: 'p1' } } });
		expect(db.writes).toEqual(['RobotArmArchiveEntry.create', 'RobotArmPoseCalibration.deleteMany', 'RobotArmPose.deleteOne', 'AuditLog.create']);
		expect(sent).toEqual([]);
	});

	it('on the floor: R2 copy, trash row, references and item archived through the API; no Mongo write at all', async () => {
		const r = await asUser(() => archiveToR2(user, 'pose', 'p1', { related: { poseCalibrations: { poseId: 'p1' } } }));
		expect(r2.store.size).toBe(1);
		expect(db.writes).toEqual([]);
		expect(sent.map((s) => s.permission)).toEqual(['records.createArchiveEntry', 'settings.archivePoseCalibration', 'settings.archivePose', 'logs.appendAudit']);
		expect(sent[0].data).toMatchObject({ id: 'entry1', doc: { kind: 'pose', itemId: 'p1', name: 'Grab' } });
		expect(sent[0].data.doc.archivedAt).toBeUndefined();
		expect(sent[1]).toMatchObject({ target: { id: 'ref1' }, data: { status: 'superseded' } });
		expect(sent[2]).toMatchObject({ target: { id: 'p1' }, data: {} });
		expect(r.expiresAt.toISOString()).toBe('2027-01-10T15:00:00.000Z');
	});

	it('on the floor: an item already archived in place is refused before any upload', async () => {
		db.pose = { ...db.pose!, archivedAt: new Date() };
		await expect(asUser(() => archiveToR2(user, 'pose', 'p1'))).rejects.toMatchObject({ status: 409 });
		expect(r2.store.size).toBe(0);
		expect(sent).toEqual([]);
	});

	it('on the floor: a trash row the cloud refuses takes the R2 copy back and archives nothing', async () => {
		_setFloorSender(async (permission) => (permission === 'records.createArchiveEntry' ? { ok: false, status: null, error: 'Needs The Internet' } : { ok: true, result: null }));
		await expect(asUser(() => archiveToR2(user, 'pose', 'p1'))).rejects.toThrow(/Needs The Internet/);
		expect(r2.deleted).toHaveLength(1);
		expect(db.writes).toEqual([]);
	});

	it('on the floor: Delete For Good is refused (the floor never purges)', async () => {
		flags.floor = true;
		await expect(purgeNow(user, 'pose', 'p1')).rejects.toThrow('Delete For Good Is Not Available On The Floor.');
		expect(sent).toEqual([]);
		expect(r2.deleted).toEqual([]);
	});
});

describe('restoreFromR2 (wave 3)', () => {
	const copy = (refs: Record<string, unknown>[]) => Buffer.from(JSON.stringify({ kind: 'pose', itemId: 'p1', doc: { _id: 'p1' }, related: { poseCalibrations: refs } }));

	it('on the floor: the pose archived in place and its references come back in place through the API; no Mongo write', async () => {
		db.pose = { ...db.pose!, archivedAt: new Date() };
		db.refs = [{ _id: 'ref1', poseId: 'p1', status: 'superseded', archivedAt: new Date() }];
		db.entries = [{ _id: 'entry1', name: 'Grab', r2Key: 'k1' }, { _id: 'entry0', name: 'Grab', r2Key: 'k0' }];
		r2.store.set('k1', copy([{ _id: 'ref1', status: 'active' }]));
		expect(await asUser(() => restoreFromR2(user, 'pose', 'p1'))).toEqual({ name: 'Grab' });
		expect(db.writes).toEqual([]);
		expect(sent.map((s) => s.permission)).toEqual(['settings.restorePoseCalibration', 'settings.restorePose', 'logs.appendAudit']);
		expect(sent[0]).toMatchObject({ target: { id: 'ref1' }, data: { status: 'active' } });
		expect(sent[1]).toMatchObject({ target: { id: 'p1' }, data: { entryIds: ['entry1', 'entry0'] } });
		expect(r2.deleted).toEqual(['k1', 'k0']);
	});

	it('on the floor: an item deleted off the floor (only in R2), or one that is live, is refused with nothing sent', async () => {
		db.entries = [{ _id: 'entry1', name: 'Grab', r2Key: 'k1' }];
		await expect(asUser(() => restoreFromR2(user, 'pose', 'p1'))).rejects.toMatchObject({ status: 409 });
		db.pose = null;
		await expect(asUser(() => restoreFromR2(user, 'pose', 'p1'))).rejects.toThrow(/Deleted Off The Floor/);
		db.entries = [];
		await expect(asUser(() => restoreFromR2(user, 'pose', 'p1'))).rejects.toMatchObject({ status: 404 });
		expect(sent).toEqual([]);
		expect(r2.deleted).toEqual([]);
	});

	it('on the floor: a refused restore keeps the R2 copies', async () => {
		db.pose = { ...db.pose!, archivedAt: new Date() };
		db.refs = [];
		db.entries = [{ _id: 'entry1', name: 'Grab', r2Key: 'k1' }];
		r2.store.set('k1', copy([]));
		_setFloorSender(async () => ({ ok: false, status: null, error: 'Needs The Internet' }));
		await expect(asUser(() => restoreFromR2(user, 'pose', 'p1'))).rejects.toThrow(/Needs The Internet/);
		expect(r2.deleted).toEqual([]);
	});

	it('on the floor: a kind with no restore permission is refused', async () => {
		db.entries = [{ _id: 'entry1', name: 'Preset', r2Key: 'k1' }];
		await expect(asUser(() => restoreFromR2(user, 'camera_preset', 'c1'))).rejects.toThrow('Restore Is Not Available On The Floor.');
	});
});

// The floor flag for the asUser cases.
beforeEach(() => {
	const t = expect.getState().currentTestName ?? '';
	if (/on the floor/.test(t)) flags.floor = true;
});

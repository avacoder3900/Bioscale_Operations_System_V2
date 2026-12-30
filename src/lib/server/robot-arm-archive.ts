/**
 * Robot Arm archive = R2 trash, 30 days (Alejandro, 2026-11-04).
 *
 * Pressing Archive (or Retire, or recapturing a reference that replaces an old
 * one) moves the item out of Mongo into R2: BIMS uploads a JSON copy through
 * the R2 Worker, downloads it back and compares it byte for byte
 * (uploadVerified), writes a RobotArmArchiveEntry row (the trash list), and
 * only then deletes the item from its collection. For 30 days it can be
 * restored from R2; then the daily cron (/api/cron/purge-robot-arm-archive)
 * deletes the R2 object and marks the row purged. Nothing is kept after that.
 *
 * In use = refused: a pose in a move set, a move set in a sequence, a move set
 * or sequence chosen as a Run (wax fill) animation. The refusal names every
 * user (ArchiveInUseError.users), so they can all be cleared at once.
 *
 * Covered kinds: pose (with its camera references), move set, sequence,
 * pose camera reference, Arm Home calibration, camera preset, recording
 * clean-up. AprilTags are not archived this way (reassigned, never deleted).
 *
 * Per Robot Arm Set (ROBOT-ARM-SETS-DESIGN Step 6): a trash row carries the `setId` of
 * the item it holds (none for an item from before Sets, which is Set 1's), so
 * each Set's trash lists filter by it (setRowFilter). A Set N item's R2 copy
 * goes under `<setId>/`; Set 1 keeps today's keys. Existing copies never move.
 */
import { createHash } from 'node:crypto';
import { connectDB } from '$lib/server/db/connection';
import { AuditLog, generateId } from '$lib/server/db';
import {
	ArmWaxFillSettings,
	RobotArmArchiveEntry,
	RobotArmCameraPreset,
	RobotArmMoveSet,
	RobotArmPose,
	RobotArmPoseCalibration,
	RobotArmRecordingCleanup,
	RobotArmSequence,
	RobotArmTagCalibration
} from '$lib/server/db/models';
import { deleteViaWorker, downloadViaWorker, uploadViaWorker } from '$lib/server/services/r2';
import { setR2KeyForId } from './robot-arm-set-data';
import { floorAudit, floorWrite, onFloor } from './floor/api-write';

export const ARCHIVE_DAYS = 30;
const R2_PREFIX = 'robot-arm/archive';
const DAY_MS = 24 * 60 * 60 * 1000;

export type ArchiveKind = 'pose' | 'move_set' | 'sequence' | 'pose_calibration' | 'tag_calibration' | 'camera_preset' | 'cleanup';

/* eslint-disable @typescript-eslint/no-explicit-any */
const MODEL: Record<ArchiveKind, any> = {
	pose: RobotArmPose,
	move_set: RobotArmMoveSet,
	sequence: RobotArmSequence,
	pose_calibration: RobotArmPoseCalibration,
	tag_calibration: RobotArmTagCalibration,
	camera_preset: RobotArmCameraPreset,
	cleanup: RobotArmRecordingCleanup
};
/** Documents that travel with an item (a pose's camera references), by name in the R2 copy. */
const RELATED: Record<string, any> = { poseCalibrations: RobotArmPoseCalibration };

/**
 * The floor (Floor Write API, 2026-12-11): the item is archived in place by its kind's permission
 * (never deleted), after the R2 copy and records.createArchiveEntry. `status`: what it is retired
 * to first, so lists that read by status stop showing it.
 */
const FLOOR_ARCHIVE: Record<ArchiveKind, { permission: string; status?: string }> = {
	pose: { permission: 'settings.archivePose' },
	move_set: { permission: 'settings.archiveMoveSet' },
	sequence: { permission: 'settings.archiveSequence' },
	pose_calibration: { permission: 'settings.archivePoseCalibration', status: 'superseded' },
	tag_calibration: { permission: 'settings.archiveTagCalibration', status: 'superseded' },
	camera_preset: { permission: 'settings.archiveCameraPreset' },
	cleanup: { permission: 'records.archiveCleanup', status: 'archived' }
};
const FLOOR_RELATED: Record<string, ArchiveKind> = { poseCalibrations: 'pose_calibration' };
/**
 * Restore on the floor (Floor Write API wave 3): the item archived in place comes back in place
 * (restoreById), its open trash rows closed. Kinds with no restore permission are refused there.
 */
const FLOOR_RESTORE: Partial<Record<ArchiveKind, string>> = {
	pose: 'settings.restorePose',
	move_set: 'settings.restoreMoveSet',
	sequence: 'settings.restoreSequence',
	pose_calibration: 'settings.restorePoseCalibration'
};

/** Delete For Good removes what the floor only archives: never on the floor (the cloud's purge cron only). */
function refuseOnFloor(what: string): void {
	if (onFloor()) throw new ArchiveError(`${what} Is Not Available On The Floor.`, 409);
}

type User = { _id: string; username: string };
const opRef = (u: User) => ({ _id: u._id, username: u.username });
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** Upload, then read the object back and compare; throws unless R2 holds exactly `buffer`. */
export async function uploadVerified(buffer: Buffer, key: string, contentType: string): Promise<void> {
	await uploadViaWorker(buffer, key, contentType);
	const back = await downloadViaWorker(key);
	if (back.length !== buffer.length || sha256(back) !== sha256(buffer)) {
		throw new Error(`R2 copy of ${key} does not match what was uploaded (${back.length} of ${buffer.length} bytes)`);
	}
}

/**
 * The R2 key of a NEW trash copy of an item of `setId`: today's key for Set 1
 * and items from before Sets, `<setId>/` first for Set N.
 */
export async function archiveR2Key(kind: ArchiveKind, itemId: string, entryId: string, setId?: string | null): Promise<string> {
	return setR2KeyForId(setId, `${R2_PREFIX}/${kind}/${itemId}-${entryId}.json`);
}

export class ArchiveError extends Error {
	constructor(
		message: string,
		public status = 400
	) {
		super(message);
	}
}

/** Archive refused: the item is still used. `users` lists every one of them. */
export class ArchiveInUseError extends ArchiveError {
	constructor(
		public itemName: string,
		public users: string[]
	) {
		super(`"${itemName}" is still used by ${users.join(', ')}. Remove it there first.`, 409);
	}
}

const RUN_SLOTS = [
	['grabAnimation', 'Run Grab animation'],
	['withdrawAnimation', 'Run Withdraw animation'],
	['failAnimation', 'Run Fail animation']
] as const;

/** Everything that still uses this item; empty = free to archive. */
export async function whoUses(kind: ArchiveKind, id: string): Promise<string[]> {
	await connectDB();
	const out: string[] = [];
	// The floor archives in place (2026-12-11): an archived user no longer counts.
	const live = onFloor() ? { archivedAt: null } : {};
	if (kind === 'pose') {
		const sets = (await RobotArmMoveSet.find({ 'keyframes.poseId': id, ...live }).select('name').lean()) as any[];
		for (const s of sets) out.push(`move set "${s.name}"`);
	}
	if (kind === 'move_set') {
		const seqs = (await RobotArmSequence.find({ 'items.moveSetId': id, ...live }).select('name').lean()) as any[];
		for (const s of seqs) out.push(`sequence "${s.name}"`);
	}
	if (kind === 'move_set' || kind === 'sequence') {
		const s = (await ArmWaxFillSettings.findById('default').select('grabAnimation withdrawAnimation failAnimation').lean()) as any;
		for (const [field, label] of RUN_SLOTS) if (s?.[field]?.kind === kind && s[field].id === id) out.push(label);
	}
	return out;
}

/**
 * Move one item to the R2 trash. `related` names documents that go with it
 * and come back with it (a pose's camera references). Throws ArchiveInUseError
 * while something uses it, and leaves everything as it was if the R2 copy
 * cannot be proven.
 */
export async function archiveToR2(
	user: User,
	kind: ArchiveKind,
	id: string,
	o: { name?: string; meta?: Record<string, unknown> | ((doc: any) => Record<string, unknown>); related?: Record<string, object>; archivedAt?: Date; skipInUse?: boolean } = {}
): Promise<{ entryId: string; expiresAt: Date }> {
	await connectDB();
	const doc = (await MODEL[kind].findById(id).lean()) as any;
	if (!doc) throw new ArchiveError('Not found.', 404);
	const name = o.name ?? String(doc.name ?? doc.cameraName ?? id);
	if (onFloor() && doc.archivedAt) throw new ArchiveError(`"${name}" is already deleted.`, 409);
	if (!o.skipInUse) {
		const users = await whoUses(kind, id);
		if (users.length) throw new ArchiveInUseError(name, users);
	}
	const related: Record<string, any[]> = {};
	for (const [key, filter] of Object.entries(o.related ?? {})) related[key] = await RELATED[key].find(onFloor() ? { ...filter, archivedAt: null } : filter).lean();

	const entryId = generateId();
	const archivedAt = o.archivedAt ?? new Date();
	const expiresAt = new Date(archivedAt.getTime() + ARCHIVE_DAYS * DAY_MS);
	const setId = typeof doc.setId === 'string' && doc.setId ? doc.setId : null;
	const r2Key = await archiveR2Key(kind, id, entryId, setId);
	const body = Buffer.from(JSON.stringify({ kind, itemId: id, archivedAt: archivedAt.toISOString(), doc, related }), 'utf8');
	try {
		await uploadVerified(body, r2Key, 'application/json');
	} catch (err) {
		throw new ArchiveError(`Could not save "${name}" to R2, so it was not archived: ${(err as Error).message}`, 502);
	}
	const meta = typeof o.meta === 'function' ? o.meta(doc) : (o.meta ?? {});
	if (onFloor()) return archiveOnFloor(user, { kind, id, entryId, setId, name, r2Key, body, meta, related });
	await RobotArmArchiveEntry.create({ _id: entryId, kind, itemId: id, ...(setId ? { setId } : {}), name, r2Key, sizeBytes: body.length, meta, archivedAt, archivedBy: opRef(user), expiresAt });
	let removed = 0;
	try {
		for (const [key, filter] of Object.entries(o.related ?? {})) await RELATED[key].deleteMany(filter);
		removed = (await MODEL[kind].deleteOne({ _id: id })).deletedCount ?? 0;
	} catch (err) {
		// The item is still in Mongo: undo the trash row and the R2 copy.
		await RobotArmArchiveEntry.updateOne({ _id: entryId }, { $set: { restoredAt: new Date(), restoredBy: opRef(user) } });
		await deleteViaWorker(r2Key).catch(() => {});
		throw new ArchiveError(`"${name}" was not archived: ${(err as Error).message}`, 500);
	}
	if (!removed) {
		// Archived twice at once (a double click, 2026-11-04 made 2-3 rows per pose): the request that
		// removed it keeps its row; this one's row and R2 copy go.
		await RobotArmArchiveEntry.updateOne({ _id: entryId }, { $set: { purgedAt: new Date() } });
		await deleteViaWorker(r2Key).catch(() => {});
		throw new ArchiveError(`"${name}" is already deleted.`, 409);
	}
	await AuditLog.create({
		_id: generateId(),
		tableName: 'robot_arm_archive_entries',
		recordId: entryId,
		action: 'robot_arm.archive.to_r2',
		newData: { kind, itemId: id, setId, name, r2Key, expiresAt: expiresAt.toISOString(), related: Object.fromEntries(Object.entries(related).map(([k, v]) => [k, v.length])), userId: user._id },
		changedBy: user.username
	});
	return { entryId, expiresAt };
}

/**
 * archiveToR2's database part on the floor (Floor Write API, 2026-12-11), after the verified R2 copy:
 * the trash row (records.createArchiveEntry, stamped and dated by the cloud), then each related
 * record and the item archived in place, one call each. Nothing is deleted from Mongo.
 */
async function archiveOnFloor(
	user: User,
	a: { kind: ArchiveKind; id: string; entryId: string; setId: string | null; name: string; r2Key: string; body: Buffer; meta: Record<string, unknown>; related: Record<string, any[]> }
): Promise<{ entryId: string; expiresAt: Date }> {
	let expiresAt: Date;
	try {
		const r = await floorWrite<{ expiresAt: string }>('records.createArchiveEntry', {
			data: { id: a.entryId, doc: { kind: a.kind, itemId: a.id, ...(a.setId ? { setId: a.setId } : {}), name: a.name, r2Key: a.r2Key, sizeBytes: a.body.length, meta: JSON.parse(JSON.stringify(a.meta)) } }
		});
		expiresAt = r?.expiresAt ? new Date(r.expiresAt) : new Date(Date.now() + ARCHIVE_DAYS * DAY_MS);
	} catch (err) {
		await deleteViaWorker(a.r2Key).catch(() => {});
		throw new ArchiveError(`"${a.name}" was not archived: ${(err as Error).message}`, 503);
	}
	for (const [key, docs] of Object.entries(a.related)) {
		const f = FLOOR_ARCHIVE[FLOOR_RELATED[key]];
		for (const d of docs) await floorWrite(f.permission, { target: { id: String(d._id) }, data: f.status ? { status: f.status } : {} });
	}
	const f = FLOOR_ARCHIVE[a.kind];
	const r = await floorWrite<{ archived: boolean }>(f.permission, { target: { id: a.id }, data: f.status ? { status: f.status } : {} });
	if (r && r.archived === false) throw new ArchiveError(`"${a.name}" is already deleted.`, 409);
	await floorAudit({
		tableName: 'robot_arm_archive_entries',
		recordId: a.entryId,
		action: 'robot_arm.archive.to_r2',
		details: { kind: a.kind, itemId: a.id, setId: a.setId, name: a.name, r2Key: a.r2Key, expiresAt: expiresAt.toISOString(), related: Object.fromEntries(Object.entries(a.related).map(([k, v]) => [k, v.length])), archivedInPlace: true, userId: user._id }
	});
	return { entryId: a.entryId, expiresAt };
}

/**
 * Move superseded references / calibrations to the R2 trash right after they
 * were superseded. Never throws: a copy that cannot be proven leaves the item
 * superseded in Mongo, and the error is logged and returned.
 */
export async function archiveSuperseded(
	user: User,
	kind: 'pose_calibration' | 'tag_calibration',
	ids: string[],
	meta?: (doc: any) => Record<string, unknown>
): Promise<string[]> {
	const errors: string[] = [];
	for (const id of ids) {
		try {
			await archiveToR2(user, kind, id, { skipInUse: true, ...(meta ? { meta } : {}) });
		} catch (err) {
			errors.push(`${id}: ${(err as Error).message}`);
			console.error(`[robot-arm-archive] ${kind} ${id} stays superseded in Mongo: ${(err as Error).message}`);
		}
	}
	return errors;
}

/** Calibration History rows: what the Arm Home history list shows, kept in the trash row. */
export function tagCalibrationMeta(d: any): Record<string, unknown> {
	return {
		cameraName: d.cameraName,
		capturedAt: d.capturedAt,
		capturedBy: d.capturedBy ?? null,
		note: d.note ?? null,
		supersededAt: d.supersededAt ?? new Date(),
		tags: (d.tags ?? []).map((t: any) => ({ tagId: t.tagId, name: t.name, role: t.role }))
	};
}

/** Trash rows still in R2 (not restored, not purged), newest first, one per item. */
export async function listArchived(kind: ArchiveKind, filter: Record<string, unknown> = {}, limit = 500): Promise<any[]> {
	await connectDB();
	const rows = (await RobotArmArchiveEntry.find({ kind, restoredAt: null, purgedAt: null, ...filter }).sort({ archivedAt: -1 }).limit(limit).lean()) as any[];
	const seen = new Set<string>();
	return rows.filter((r) => !seen.has(r.itemId) && !!seen.add(r.itemId));
}

/** Put an archived item back from R2, under its old id. */
export async function restoreFromR2(user: User, kind: ArchiveKind, itemId: string): Promise<{ name: string }> {
	if (onFloor()) return restoreOnFloor(user, kind, itemId);
	await connectDB();
	const entry = (await RobotArmArchiveEntry.findOne({ kind, itemId, restoredAt: null, purgedAt: null }).sort({ archivedAt: -1 }).lean()) as any;
	if (!entry) throw new ArchiveError('That item is no longer in the archive.', 404);
	if (await MODEL[kind].exists({ _id: itemId })) throw new ArchiveError(`"${entry.name}" already exists.`, 409);
	let copy: { doc: any; related?: Record<string, any[]> };
	try {
		copy = JSON.parse((await downloadViaWorker(entry.r2Key)).toString('utf8'));
	} catch (err) {
		throw new ArchiveError(`Could not read "${entry.name}" from R2: ${(err as Error).message}`, 502);
	}
	// castObject turns the JSON (dates as strings) back into the schema's types; insert keeps timestamps as they were.
	await MODEL[kind].collection.insertOne(MODEL[kind].castObject(copy.doc));
	for (const [key, docs] of Object.entries(copy.related ?? {})) {
		const model = RELATED[key];
		if (model && docs.length) await model.collection.insertMany(docs.map((d) => model.castObject(d)));
	}
	// Every open row of the item (a double click left extra ones) is closed with it.
	const open = (await RobotArmArchiveEntry.find({ kind, itemId, restoredAt: null, purgedAt: null }).select('r2Key').lean()) as any[];
	await RobotArmArchiveEntry.updateMany({ _id: { $in: open.map((r) => r._id) } }, { $set: { restoredAt: new Date(), restoredBy: opRef(user) } });
	for (const r of open) await deleteViaWorker(r.r2Key).catch(() => {});
	await AuditLog.create({
		_id: generateId(),
		tableName: 'robot_arm_archive_entries',
		recordId: String(entry._id),
		action: 'robot_arm.archive.restore',
		newData: { kind, itemId, name: entry.name, userId: user._id },
		changedBy: user.username
	});
	return { name: entry.name };
}

/**
 * restoreFromR2 on the floor (Floor Write API wave 3). The floor archives in place, so the item is
 * still in Mongo with archivedAt set: its camera references (from the R2 copy's list) and then the
 * item are restored in place, one call each, and the item's call closes its open trash rows. An item
 * archived off the floor is only in R2 (deleted from Mongo): that restore stays off the floor.
 * Nothing is written to Mongo here; the R2 copies go only after the restore went through.
 */
async function restoreOnFloor(user: User, kind: ArchiveKind, itemId: string): Promise<{ name: string }> {
	const permission = FLOOR_RESTORE[kind];
	if (!permission) throw new ArchiveError('Restore Is Not Available On The Floor.', 409);
	await connectDB();
	const open = (await RobotArmArchiveEntry.find({ kind, itemId, restoredAt: null, purgedAt: null }).sort({ archivedAt: -1 }).select('_id name r2Key').lean()) as any[];
	const entry = open[0];
	if (!entry) throw new ArchiveError('That item is no longer in the archive.', 404);
	const live = (await MODEL[kind].findById(itemId).select('archivedAt').lean()) as any;
	if (!live) throw new ArchiveError(`"${entry.name}" Was Deleted Off The Floor: Restore It From The Cloud BIMS.`, 409);
	if (!live.archivedAt) throw new ArchiveError(`"${entry.name}" already exists.`, 409);
	let copy: { related?: Record<string, any[]> } = {};
	if (kind === 'pose') {
		try {
			copy = JSON.parse((await downloadViaWorker(entry.r2Key)).toString('utf8'));
		} catch (err) {
			throw new ArchiveError(`Could not read "${entry.name}" from R2: ${(err as Error).message}`, 502);
		}
	}
	let related = 0;
	for (const [key, docs] of Object.entries(copy.related ?? {})) {
		const relKind = FLOOR_RELATED[key];
		const relPermission = relKind ? FLOOR_RESTORE[relKind] : undefined;
		if (!relKind || !relPermission) continue;
		for (const d of docs ?? []) {
			const cur = (await MODEL[relKind].findById(String(d._id)).select('archivedAt').lean()) as any;
			if (!cur?.archivedAt) continue;
			await floorWrite(relPermission, { target: { id: String(d._id) }, data: d.status === 'active' || d.status === 'superseded' ? { status: d.status } : {} });
			related++;
		}
	}
	const closing = open.slice(0, 10);
	await floorWrite(permission, { target: { id: itemId }, data: { entryIds: closing.map((r) => String(r._id)) } });
	for (const r of closing) await deleteViaWorker(r.r2Key).catch(() => {});
	await floorAudit({
		tableName: 'robot_arm_archive_entries',
		recordId: String(entry._id),
		action: 'robot_arm.archive.restore',
		details: { kind, itemId, name: entry.name, related, restoredInPlace: true, userId: user._id }
	});
	return { name: entry.name };
}

/** Delete an archived item from R2 now (Delete For Good); the row is marked purged. */
export async function purgeNow(user: User, kind: ArchiveKind, itemId: string): Promise<{ name: string } | null> {
	refuseOnFloor('Delete For Good');
	await connectDB();
	const open = (await RobotArmArchiveEntry.find({ kind, itemId, restoredAt: null, purgedAt: null }).sort({ archivedAt: -1 }).lean()) as any[];
	const entry = open[0];
	if (!entry) return null;
	for (const r of open) {
		await deleteViaWorker(r.r2Key);
		await RobotArmArchiveEntry.updateOne({ _id: r._id }, { $set: { purgedAt: new Date() } });
	}
	await AuditLog.create({
		_id: generateId(),
		tableName: 'robot_arm_archive_entries',
		recordId: String(entry._id),
		action: 'robot_arm.archive.purge_now',
		newData: { kind, itemId, name: entry.name, r2Key: entry.r2Key, userId: user._id },
		changedBy: user.username
	});
	return { name: entry.name };
}

export interface PurgeReport {
	purged: number;
	failed: { id: string; error: string }[];
}

/** Daily: R2 objects past their 30 days are deleted; their rows are marked purged. */
export async function purgeExpiredArchive(now = new Date()): Promise<PurgeReport> {
	await connectDB();
	const due = (await RobotArmArchiveEntry.find({ expiresAt: { $lte: now }, restoredAt: null, purgedAt: null }).select('_id r2Key').limit(500).lean()) as any[];
	const report: PurgeReport = { purged: 0, failed: [] };
	for (const e of due) {
		try {
			await deleteViaWorker(e.r2Key);
			await RobotArmArchiveEntry.updateOne({ _id: e._id }, { $set: { purgedAt: new Date() } });
			report.purged++;
		} catch (err) {
			report.failed.push({ id: String(e._id), error: (err as Error).message });
		}
	}
	if (report.purged || report.failed.length) {
		await AuditLog.create({
			_id: generateId(),
			tableName: 'robot_arm_archive_entries',
			recordId: 'cron-bulk',
			action: 'robot_arm.archive.purge',
			newData: { ...report, cutoff: now.toISOString() },
			changedBy: 'system-cron'
		});
	}
	return report;
}

/**
 * Floor write API permissions, group 'records' (wave 2, 2026-12-11): clean-up
 * drafts, the recording trash, Maintenance test runs and the Robot Arm R2
 * trash list. One kind of record per permission (../record-permissions.ts),
 * each one record by id, written only through ctx.helpers.
 *
 * Clean-up Send To Animate inserts several records (poses, a move set, the
 * draft's link to it): the floor sends one call per record, settings.createPose
 * for each pose, settings.createMoveSet, then records.updateCleanup.
 *
 * records.createArchiveEntry is the R2 trash row the floor writes after it
 * uploaded the copy itself. Its archivedAt/archivedBy (when and by whom it went
 * to the trash) are set by archiveById, so they are the cloud's clock and the
 * signed-in user; expiresAt is 30 days after that.
 *
 * Only this group's own agent edits this file; permissions/index.ts already includes it.
 */
import { z } from 'zod';
import { definePermission, FloorApiError, type FloorPermission } from '../define';
import { RECORD_ID_RE } from '../helpers';
import { docSchemaOf } from '../mongoose-zod';
import { recordPermissions } from '../record-permissions';
import { RobotArmRecordingCleanup } from '../../db/models/robot-arm-recording-cleanup';
import { RobotArmDeletedRecording } from '../../db/models/robot-arm-deleted-recording';
import { RobotArmTestRun } from '../../db/models/robot-arm-test-run';
import { RobotArmArchiveEntry } from '../../db/models/robot-arm-archive-entry';

/** The R2 trash keeps an item this long (robot-arm-archive.ts ARCHIVE_DAYS). */
export const ARCHIVE_ENTRY_DAYS = 30;
const DAY_MS = 86_400_000;

/** What the floor sends for a trash row; the rest is the cloud's (dates, who, restore and purge state). */
const archiveEntryDoc = docSchemaOf(RobotArmArchiveEntry.schema, ['expiresAt', 'restoredAt', 'restoredBy', 'purgedAt']);

export const createArchiveEntry = definePermission({
	name: 'records.createArchiveEntry',
	group: 'records',
	queueable: false,
	rateLimit: { perMin: 120 },
	target: 'none',
	schema: z.strictObject({ id: z.string().regex(RECORD_ID_RE), doc: archiveEntryDoc }),
	handler: async (ctx) => {
		const d = ctx.data.doc as Record<string, unknown>;
		if (!d.kind || !d.itemId || !d.r2Key) throw new FloorApiError(400, 'Kind, Item And R2 Key Required');
		const doc = Object.fromEntries(Object.entries(d).filter(([, v]) => v !== undefined));
		const ins = await ctx.helpers.insertOne(RobotArmArchiveEntry, { ...doc, _id: ctx.data.id, expiresAt: new Date(ctx.now.getTime() + ARCHIVE_ENTRY_DAYS * DAY_MS) });
		// A retry finds it inserted and already stamped: archiveById answers archived: false.
		const stamp = await ctx.helpers.archiveById(RobotArmArchiveEntry, ctx.data.id);
		return { id: ins.id, inserted: ins.inserted, stamped: stamp.archived, expiresAt: new Date(ctx.now.getTime() + ARCHIVE_ENTRY_DAYS * DAY_MS).toISOString() };
	}
});

export const records: FloorPermission[] = [
	// Clean-up / overlay drafts: create, Save, Re-split, the Send To Animate link (update), Delete (archive, status 'archived').
	...recordPermissions({ group: 'records', noun: 'Cleanup', model: RobotArmRecordingCleanup, create: { perMin: 20, maxBodyBytes: 1024 * 1024 }, update: { perMin: 120, maxBodyBytes: 512 * 1024 }, archive: { perMin: 30, statuses: ['archived'] } }),
	// Recording trash: a recording deleted from the Pi (already in R2) is a record of something done; Recover is an update.
	...recordPermissions({ group: 'records', noun: 'DeletedRecording', model: RobotArmDeletedRecording, create: { perMin: 60, queueable: true }, update: { perMin: 60 } }),
	// Maintenance tests: one immutable row per test run, a record of something done.
	...recordPermissions({ group: 'records', noun: 'TestRun', model: RobotArmTestRun, create: { perMin: 120, queueable: true } }),
	createArchiveEntry
];

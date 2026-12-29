/**
 * Routine items ↔ cleaning records (hub PRD 12 §6.3–6.4), and ↔ PM records (§6.8).
 *
 * List → record: syncRoutineRecord runs after a routine item's status changed.
 * Record → list: closeRoutineItemFor / reopenRoutineItemFor run from the
 * cleaning page's sign-off and undo.
 *
 * None of these throw: the status change or the sign-off that triggered them
 * has already been saved and stands either way (R19).
 */
import { connectDB, CleaningSchedule, CleaningRecord, KanbanTask, AuditLog, generateId } from '$lib/server/db';
import { setItemStatus } from '$lib/server/list/service';
import { writePmRecord, clearPmRecord } from './pm.js';
import { CHECKLIST_MESSAGE } from './pm-logic.js';

type Actor = { _id: string; username: string };
type RoutineTask = {
	id?: string;
	_id?: string;
	title?: string;
	routine?: { kind?: string; scheduleId?: string; occurrenceDate?: string } | null;
};

const OPEN = ['holding', 'on_list', 'doing', 'waiting'];
const CLOSED = ['done', 'dropped'];
export const CLEANING_PAGE_REASON = 'Signed off on the cleaning page';

async function auditRecord(action: 'INSERT' | 'UPDATE' | 'DELETE', recordId: string, actor: Actor, reason: string, oldData?: unknown, newData?: unknown) {
	await AuditLog.create({
		_id: generateId(),
		tableName: 'cleaning_records',
		recordId,
		action,
		oldData: oldData ?? undefined,
		newData: newData ?? undefined,
		reason,
		changedBy: actor.username,
		changedAt: new Date()
	});
}

async function writeRecord(task: RoutineTask, status: 'completed' | 'skipped', actor: Actor, reason?: string) {
	const scheduleId = String(task.routine!.scheduleId);
	const dueDate = String(task.routine!.occurrenceDate); // R18: signed off for its own date, however late
	const existing: any = await CleaningRecord.findOne({ scheduleId, dueDate }).lean();
	// R21: the cleaning page (or an earlier click) already wrote this; leave it.
	if (existing?.status === status) return;

	// R19: a retired or deleted schedule still gets its record, from the item's own title.
	const schedule: any = await CleaningSchedule.findById(scheduleId).select('areaId areaName title').lean();
	const notes = reason?.trim() || (status === 'skipped' ? 'Skipped from the daily list' : undefined);
	const doc = {
		scheduleId,
		dueDate,
		areaId: schedule?.areaId,
		areaName: schedule?.areaName ?? undefined,
		title: schedule?.title ?? task.title,
		status,
		completedBy: { _id: actor._id, username: actor.username },
		performedBy: null,
		completedAt: new Date(),
		notes: notes ?? null
	};
	const saved: any = await CleaningRecord.findOneAndUpdate(
		{ scheduleId, dueDate },
		{ $set: doc, $setOnInsert: { _id: generateId() } },
		{ upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
	).lean();
	await auditRecord(
		existing ? 'UPDATE' : 'INSERT',
		String(saved._id),
		actor,
		status === 'skipped' ? 'Cleaning skipped from the daily list' : 'Cleaning signed off from the daily list',
		existing,
		saved
	);
}

async function clearRecord(task: RoutineTask, actor: Actor) {
	const scheduleId = String(task.routine!.scheduleId);
	const dueDate = String(task.routine!.occurrenceDate);
	const existing: any = await CleaningRecord.findOne({ scheduleId, dueDate }).lean();
	if (!existing) return;
	await CleaningRecord.deleteOne({ _id: existing._id });
	await auditRecord('DELETE', String(existing._id), actor, 'Cleaning sign-off cleared: item reopened on the daily list', existing);
}

/**
 * Called by the list service after a routine item moved to `to`.
 * done → sign-off (R15); dropped → skip (R16); closed → open again deletes the
 * record (R17). `opts.from` is the status before the change; without it any
 * move to an open status is treated as a reopen.
 */
export async function syncRoutineRecord(
	task: RoutineTask,
	to: string,
	actor: Actor,
	opts: { reason?: string; from?: string } = {}
): Promise<void> {
	const r = task?.routine;
	if (!r || !r.scheduleId || !r.occurrenceDate) return;
	if (r.kind === 'supply') return; // supply has no record: the item is the record
	if (r.kind === 'pm') return syncPmRecord(task, to, actor, opts);
	if (r.kind !== 'cleaning') return;
	try {
		await connectDB();
		if (to === 'done') await writeRecord(task, 'completed', actor, opts.reason);
		else if (to === 'dropped') await writeRecord(task, 'skipped', actor, opts.reason);
		else if (OPEN.includes(to) && (opts.from === undefined || CLOSED.includes(opts.from))) await clearRecord(task, actor);
	} catch (err: any) {
		console.error('[routine] cleaning record sync failed', err);
		await logOnTask(task, 'routine.sync_failed', { to, error: String(err?.message ?? err).slice(0, 300), via: 'routine' }, actor);
	}
}

async function logOnTask(task: RoutineTask, action: string, details: Record<string, unknown>, actor: Actor) {
	try {
		await KanbanTask.updateOne(
			{ _id: String(task.id ?? task._id) },
			{ $push: { activityLog: { _id: generateId(), action, details, createdAt: new Date(), createdBy: actor.username } } }
		);
	} catch {
		// Nothing more to do; the status change stands.
	}
}

/**
 * PM items: done writes the pm_records sign-off and the maintenance or
 * calibration record behind it (pm.ts). A schedule with a checklist refuses
 * done until the checklist is filled in: the list service has already saved the
 * status by the time this runs, so the refusal is to put the item straight back
 * where it was, with the reason on the item.
 */
async function syncPmRecord(task: RoutineTask, to: string, actor: Actor, opts: { reason?: string; from?: string }): Promise<void> {
	try {
		await connectDB();
		if (to === 'done') {
			const outcome = await writePmRecord(task, 'completed', actor, opts.reason);
			if (outcome === 'checklist') {
				await logOnTask(task, 'routine.checklist_required', { message: CHECKLIST_MESSAGE, via: 'routine' }, actor);
				const back = opts.from && OPEN.includes(opts.from) && opts.from !== 'holding' ? opts.from : 'on_list';
				await setItemStatus(String(task.id ?? task._id), back as 'on_list', actor, { reason: CHECKLIST_MESSAGE });
			}
		} else if (to === 'dropped') await writePmRecord(task, 'skipped', actor, opts.reason);
		else if (OPEN.includes(to) && (opts.from === undefined || CLOSED.includes(opts.from))) await clearPmRecord(task, actor);
	} catch (err: any) {
		console.error('[routine] maintenance record sync failed', err);
		await logOnTask(task, 'routine.sync_failed', { to, error: String(err?.message ?? err).slice(0, 300), via: 'routine' }, actor);
	}
}

/** R21: a sign-off or skip on the cleaning page closes the open list item for that occurrence. */
export async function closeRoutineItemFor(scheduleId: string, dueDate: string, status: 'completed' | 'skipped', actor: Actor): Promise<void> {
	try {
		await connectDB();
		const item: any = await KanbanTask.findOne({
			'routine.scheduleId': scheduleId,
			'routine.occurrenceDate': dueDate,
			listStatus: { $in: OPEN },
			archived: { $ne: true }
		})
			.select('_id')
			.lean();
		if (!item) return; // R23
		await setItemStatus(String(item._id), status === 'skipped' ? 'dropped' : 'done', actor, { reason: CLEANING_PAGE_REASON });
	} catch (err) {
		console.error('[routine] could not close the list item for a cleaning sign-off', err);
	}
}

/** R22: undo on the cleaning page puts the item back On list (holding if nobody owns it). */
export async function reopenRoutineItemFor(scheduleId: string, dueDate: string, actor: Actor): Promise<void> {
	try {
		await connectDB();
		const item: any = await KanbanTask.findOne({
			'routine.scheduleId': scheduleId,
			'routine.occurrenceDate': dueDate,
			listStatus: { $in: CLOSED }
		})
			.select('_id')
			.lean();
		if (!item) return;
		await setItemStatus(String(item._id), 'on_list', actor, { reason: 'Sign-off cleared on the cleaning page' });
	} catch (err) {
		console.error('[routine] could not reopen the list item for a cleared sign-off', err);
	}
}

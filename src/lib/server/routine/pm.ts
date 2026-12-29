/**
 * Preventive maintenance — the Mongo side (hub PRD 12 §6.8).
 *
 * Source: pm_schedules → due occurrences for the shared generator.
 * Sign-off: a done PM item writes a pm_records document and, depending on the
 * schedule, the record the rest of BIMS reads:
 *   calibration_due trigger → a CalibrationRecord with the next due date
 *   equipment target        → a `maintenance` entry in the equipment's usageLog
 *   spu target              → a closed ServiceRecord (inspection or calibration)
 *   usage trigger           → the schedule's lastCount moves up to the counter
 * Reopening the item takes exactly those back out.
 */
import {
	connectDB,
	PmSchedule,
	PmRecord,
	Equipment,
	CalibrationRecord,
	ServiceRecord,
	Spu,
	CleaningArea,
	KanbanTask,
	User,
	AuditLog,
	generateId
} from '$lib/server/db';
import { dateKey as toDateKey, todayKey } from '$lib/server/cleaning/recurrence';
import type { DueOccurrence } from './logic.js';
import {
	CHECKLIST_MESSAGE,
	PmInputError,
	checklistProblem,
	cleanPmSchedule,
	describeTrigger,
	nextCalibrationDue,
	normaliseResults,
	pmDue,
	usageCount,
	type ChecklistResult
} from './pm-logic.js';

type Actor = { _id: string; username: string };
const SYSTEM = { _id: 'system', username: 'system' };
const OPEN = ['holding', 'on_list', 'doing', 'waiting'];

async function audit(tableName: string, action: 'INSERT' | 'UPDATE' | 'DELETE', recordId: string, actor: Actor, reason: string, oldData?: unknown, newData?: unknown) {
	await AuditLog.create({ _id: generateId(), tableName, recordId, action, oldData: oldData ?? undefined, newData: newData ?? undefined, reason, changedBy: actor.username, changedAt: new Date() });
}

// ---------------------------------------------------------------------------
// Readings
// ---------------------------------------------------------------------------

type Readings = { counter: number | null; nextCalibrationDue: string | null; hasCalibration: boolean };

async function loadReadings(schedules: any[]): Promise<Map<string, Readings>> {
	const equipmentIds = [...new Set(schedules.filter((s) => s.target?.type === 'equipment' && s.target?.id).map((s) => String(s.target.id)))];
	const [equipment, calibrations] = await Promise.all([
		equipmentIds.length ? (Equipment.find({ _id: { $in: equipmentIds } }).select('usageLog.usageType').lean() as Promise<any[]>) : Promise.resolve([]),
		equipmentIds.length
			? (CalibrationRecord.aggregate([
					{ $match: { equipmentId: { $in: equipmentIds } } },
					{ $sort: { calibrationDate: -1 } },
					{ $group: { _id: '$equipmentId', nextCalibrationDue: { $first: '$nextCalibrationDue' } } }
				]) as Promise<any[]>)
			: Promise.resolve([])
	]);
	const usage = new Map(equipment.map((e) => [String(e._id), usageCount(e.usageLog)]));
	const cal = new Map(calibrations.map((c) => [String(c._id), c.nextCalibrationDue ? toDateKey(new Date(c.nextCalibrationDue)) : null]));
	const out = new Map<string, Readings>();
	for (const s of schedules) {
		const eq = s.target?.type === 'equipment' && s.target?.id ? String(s.target.id) : null;
		const t = s.trigger ?? {};
		const counter = t.kind !== 'usage' ? null : t.counter === 'manual' ? Number(t.currentCount ?? 0) : eq && usage.has(eq) ? usage.get(eq)! : null;
		out.set(String(s._id), { counter, nextCalibrationDue: eq ? (cal.get(eq) ?? null) : null, hasCalibration: !!eq && cal.has(eq) });
	}
	return out;
}

/** The PM source for the shared generator. */
export async function pmOccurrences(dateKey: string): Promise<DueOccurrence[]> {
	const schedules = (await PmSchedule.find({ isActive: true }).lean()) as any[];
	const readings = await loadReadings(schedules);
	const out: DueOccurrence[] = [];
	for (const s of schedules) {
		const due = pmDue({ _id: String(s._id), trigger: s.trigger }, dateKey, readings.get(String(s._id))!);
		if (!due) continue;
		const targetName = String(s.target?.name ?? '').trim();
		const description = [
			s.instructions?.trim(),
			due.why,
			due.dueDate ? null : `Due ${due.occurrenceDate}`,
			s.checklist?.length ? `Checklist (${s.checklist.length}): fill it in on Routine work → Maintenance before marking done.` : null
		]
			.filter(Boolean)
			.join('\n');
		out.push({
			scheduleId: String(s._id),
			occurrenceDate: due.occurrenceDate,
			title: targetName ? `${s.title} — ${targetName}` : String(s.title),
			description,
			fixedOwnerId: s.assignedTo?._id ? String(s.assignedTo._id) : null,
			tags: ['pm'],
			sort: [0, targetName, String(s.title), String(s._id)],
			rollOver: due.rollOver,
			dueDate: due.dueDate
		});
	}
	return out;
}

/** A sign-off or skip exists for this occurrence (drafts do not count). */
export async function pmRecordExists(scheduleId: string, dueDate: string): Promise<boolean> {
	return !!(await PmRecord.exists({ scheduleId, dueDate, status: { $ne: 'draft' } }));
}

/** R12.1 for PM: the missed date becomes a system-written skip. */
export async function writeMissedPmRecord(scheduleId: string, missedDate: string, to: string, fallbackTitle: string) {
	const schedule: any = await PmSchedule.findById(scheduleId).select('title target trigger.kind').lean();
	await PmRecord.deleteOne({ scheduleId, dueDate: missedDate, status: 'draft' });
	const now = new Date();
	const res: any = await PmRecord.updateOne(
		{ scheduleId, dueDate: missedDate },
		{
			$setOnInsert: {
				_id: generateId(),
				scheduleId,
				dueDate: missedDate,
				title: schedule?.title ?? fallbackTitle,
				target: schedule?.target,
				triggerKind: schedule?.trigger?.kind,
				status: 'skipped',
				completedBy: SYSTEM,
				completedAt: now,
				notes: `Missed — rolled into ${to}`
			}
		},
		{ upsert: true }
	);
	if (res?.upsertedCount) {
		const saved: any = await PmRecord.findOne({ scheduleId, dueDate: missedDate }).lean();
		await audit('pm_records', 'INSERT', String(saved?._id), SYSTEM, `Maintenance missed; rolled into ${to}`, undefined, saved);
	}
}

// ---------------------------------------------------------------------------
// Sign-off
// ---------------------------------------------------------------------------

type RoutineTask = { id?: string; _id?: string; title?: string; routine?: { kind?: string; scheduleId?: string; occurrenceDate?: string } | null };

async function undoSideEffects(rec: any, actor: Actor) {
	if (rec.calibrationRecordId) {
		const cal: any = await CalibrationRecord.findById(rec.calibrationRecordId).lean();
		if (cal) {
			await CalibrationRecord.deleteOne({ _id: cal._id });
			await audit('calibration_records', 'DELETE', String(cal._id), actor, 'Calibration sign-off cleared: item reopened on the daily list', cal);
		}
	}
	if (rec.serviceRecordId) {
		const svc: any = await ServiceRecord.findById(rec.serviceRecordId).lean();
		if (svc) {
			await ServiceRecord.deleteOne({ _id: svc._id });
			await audit('service_records', 'DELETE', String(svc._id), actor, 'Maintenance sign-off cleared: item reopened on the daily list', svc);
		}
	}
	if (rec.equipmentUsageLogId && rec.target?.id) {
		await Equipment.updateOne({ _id: rec.target.id }, { $pull: { usageLog: { _id: rec.equipmentUsageLogId } } });
	}
	if (rec.usage && rec.usage.previousLastCount != null) {
		await PmSchedule.updateOne({ _id: rec.scheduleId, 'trigger.kind': 'usage' }, { $set: { 'trigger.lastCount': rec.usage.previousLastCount } });
	}
}

/**
 * done → completed record + the downstream records; dropped → skipped record.
 * Returns 'checklist' when done is refused because the checklist is not filled
 * in (nothing is written); the caller puts the item back.
 */
export async function writePmRecord(task: RoutineTask, status: 'completed' | 'skipped', actor: Actor, reason?: string): Promise<'ok' | 'checklist'> {
	const scheduleId = String(task.routine!.scheduleId);
	const dueDate = String(task.routine!.occurrenceDate);
	const existing: any = await PmRecord.findOne({ scheduleId, dueDate }).lean();
	if (existing && existing.status === status) return 'ok';

	const schedule: any = await PmSchedule.findById(scheduleId).lean();
	const results: ChecklistResult[] = existing?.checklistResults ?? [];
	if (status === 'completed' && schedule && checklistProblem(schedule.checklist, results)) return 'checklist';
	if (existing && existing.status === 'completed') await undoSideEffects(existing, actor); // completed → skipped

	const now = new Date();
	const by = { _id: actor._id, username: actor.username };
	const notes = reason?.trim() || (status === 'skipped' ? 'Skipped from the daily list' : undefined);
	const doc: Record<string, any> = {
		scheduleId,
		dueDate,
		title: schedule?.title ?? task.title,
		target: schedule?.target ?? existing?.target,
		triggerKind: schedule?.trigger?.kind ?? existing?.triggerKind,
		status,
		completedBy: by,
		completedAt: now,
		notes: notes ?? null,
		checklistResults: results,
		calibrationRecordId: null,
		serviceRecordId: null,
		equipmentUsageLogId: null,
		usage: null
	};

	if (status === 'completed' && schedule) {
		const target = schedule.target ?? {};
		const trig = schedule.trigger ?? {};
		const equipment: any = target.type === 'equipment' && target.id ? await Equipment.findById(target.id).select('name equipmentType usageLog.usageType').lean() : null;

		if (trig.kind === 'usage') {
			const count = trig.counter === 'manual' ? Number(trig.currentCount ?? 0) : equipment ? usageCount(equipment.usageLog) : Number(trig.lastCount ?? 0);
			doc.usage = { previousLastCount: Number(trig.lastCount ?? 0), countAtSignOff: count };
			await PmSchedule.updateOne({ _id: scheduleId }, { $set: { 'trigger.lastCount': count } });
		}
		if (equipment) {
			const logId = generateId();
			await Equipment.updateOne(
				{ _id: equipment._id },
				{ $push: { usageLog: { _id: logId, usageType: 'maintenance', operator: by, notes: `PM: ${schedule.title}${notes ? ` — ${notes}` : ''}`.slice(0, 500), createdAt: now } } }
			);
			doc.equipmentUsageLogId = logId;
		}
		if (trig.kind === 'calibration_due' && equipment) {
			const previous: any = await CalibrationRecord.findOne({ equipmentId: String(equipment._id) }).sort({ calibrationDate: -1 }).select('calibrationDate nextCalibrationDue').lean();
			const cal = await CalibrationRecord.create({
				_id: generateId(),
				equipmentId: String(equipment._id),
				equipmentType: equipment.equipmentType ?? 'other',
				calibrationDate: now,
				nextCalibrationDue: nextCalibrationDue(now, trig, previous),
				performedBy: by,
				results: { source: 'pm', pmScheduleId: scheduleId, checklist: results },
				status: 'pass',
				notes: notes ?? `Signed off from the daily list: ${schedule.title}`
			});
			doc.calibrationRecordId = String(cal._id);
			await audit('calibration_records', 'INSERT', String(cal._id), actor, 'Calibration signed off from the daily list', undefined, cal.toObject());
		}
		if (target.type === 'spu' && target.id) {
			const spu: any = await Spu.findById(target.id).select('udi barcode status').lean();
			if (spu) {
				const svc = await ServiceRecord.create({
					_id: generateId(),
					spuId: String(spu._id),
					spuUdi: spu.udi,
					spuBarcode: spu.barcode,
					serviceType: trig.kind === 'calibration_due' ? 'calibration' : 'inspection',
					status: 'closed',
					reason: `PM: ${schedule.title}`,
					previousStatus: spu.status,
					returnedToStatus: spu.status,
					openedAt: now,
					openedBy: by,
					closedAt: now,
					closedBy: by,
					resolution: notes ?? 'Preventive maintenance signed off from the daily list',
					findings: results.map((r) => ({ _id: generateId(), text: [r.text, r.value ? `${r.value}${r.unit ? ` ${r.unit}` : ''}` : null].filter(Boolean).join(': '), outcome: 'ok', addedAt: now, addedBy: by }))
				});
				doc.serviceRecordId = String(svc._id);
				await audit('service_records', 'INSERT', String(svc._id), actor, 'Maintenance signed off from the daily list', undefined, svc.toObject());
			}
		}
	}

	const saved: any = await PmRecord.findOneAndUpdate(
		{ scheduleId, dueDate },
		{ $set: doc, $setOnInsert: { _id: generateId() } },
		{ upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
	).lean();
	await audit(
		'pm_records',
		existing ? 'UPDATE' : 'INSERT',
		String(saved._id),
		actor,
		status === 'skipped' ? 'Maintenance skipped from the daily list' : 'Maintenance signed off from the daily list',
		existing,
		saved
	);
	return 'ok';
}

/** Reopen: the record goes (checklist values stay as a draft) and so does everything the sign-off wrote. */
export async function clearPmRecord(task: RoutineTask, actor: Actor) {
	const scheduleId = String(task.routine!.scheduleId);
	const dueDate = String(task.routine!.occurrenceDate);
	const existing: any = await PmRecord.findOne({ scheduleId, dueDate }).lean();
	if (!existing || existing.status === 'draft') return;
	if (existing.status === 'completed') await undoSideEffects(existing, actor);
	if (existing.checklistResults?.length) {
		await PmRecord.updateOne(
			{ _id: existing._id },
			{ $set: { status: 'draft', calibrationRecordId: null, serviceRecordId: null, equipmentUsageLogId: null, usage: null, notes: null }, $unset: { completedBy: 1, completedAt: 1 } }
		);
	} else {
		await PmRecord.deleteOne({ _id: existing._id });
	}
	await audit('pm_records', 'DELETE', String(existing._id), actor, 'Maintenance sign-off cleared: item reopened on the daily list', existing);
}

// ---------------------------------------------------------------------------
// Checklist entry and sign-off from /list/routine
// ---------------------------------------------------------------------------

async function pmTask(taskId: string): Promise<any> {
	const task: any = await KanbanTask.findOne({ _id: taskId, 'routine.kind': 'pm' }).select('_id title listStatus routine').lean();
	if (!task) throw new PmInputError('That is not a maintenance item.');
	return task;
}

/** Save checklist values before the sign-off. Refused once the occurrence is signed off or skipped. */
export async function saveChecklist(taskId: string, rawResults: unknown, actor: Actor): Promise<ChecklistResult[]> {
	await connectDB();
	const task = await pmTask(taskId);
	const scheduleId = String(task.routine.scheduleId);
	const dueDate = String(task.routine.occurrenceDate);
	const schedule: any = await PmSchedule.findById(scheduleId).lean();
	if (!schedule) throw new PmInputError('The schedule for this item no longer exists.');
	const existing: any = await PmRecord.findOne({ scheduleId, dueDate }).select('status').lean();
	if (existing && existing.status !== 'draft') throw new PmInputError('This maintenance is already signed off. Reopen the item to change it.');
	const results = normaliseResults(schedule.checklist ?? [], rawResults);
	await PmRecord.updateOne(
		{ scheduleId, dueDate },
		{
			$set: { checklistResults: results, status: 'draft', title: schedule.title, target: schedule.target, triggerKind: schedule.trigger?.kind },
			$setOnInsert: { _id: generateId(), scheduleId, dueDate }
		},
		{ upsert: true }
	);
	void actor;
	return results;
}

/** Sign off from the Maintenance tab: checklist first, then done through the list service. */
export async function completePmItem(taskId: string, input: { results?: unknown; notes?: unknown }, actor: Actor) {
	await connectDB();
	const task = await pmTask(taskId);
	if (!OPEN.includes(task.listStatus)) throw new PmInputError('That item is already closed.');
	const schedule: any = await PmSchedule.findById(String(task.routine.scheduleId)).lean();
	if (schedule?.checklist?.length) {
		const results = input.results === undefined ? null : await saveChecklist(taskId, input.results, actor);
		const stored = results ?? ((await PmRecord.findOne({ scheduleId: task.routine.scheduleId, dueDate: task.routine.occurrenceDate }).lean()) as any)?.checklistResults ?? [];
		if (checklistProblem(schedule.checklist, stored)) throw new PmInputError(CHECKLIST_MESSAGE);
	}
	const { setItemStatus } = await import('$lib/server/list/service');
	return setItemStatus(String(task._id), 'done', actor, { reason: String(input.notes ?? '').trim().slice(0, 500) || undefined });
}

// ---------------------------------------------------------------------------
// Schedules: read and edit
// ---------------------------------------------------------------------------

async function resolveOwner(userId: unknown): Promise<{ _id: string; username: string } | undefined> {
	if (!userId) return undefined;
	const u: any = await User.findById(String(userId)).select('_id username').lean();
	if (!u) throw new PmInputError(`Unknown user: ${String(userId)}.`);
	return { _id: String(u._id), username: String(u.username) };
}

async function resolveTarget(target: { type: string; id?: string; name?: string }) {
	if (!target.id) return target;
	if (target.type === 'equipment') {
		const e: any = await Equipment.findById(target.id).select('name').lean();
		if (!e) throw new PmInputError('That equipment no longer exists.');
		return { ...target, name: e.name ?? target.name ?? target.id };
	}
	if (target.type === 'area') {
		const a: any = await CleaningArea.findById(target.id).select('name').lean();
		if (!a) throw new PmInputError('That area no longer exists.');
		return { ...target, name: a.name };
	}
	if (target.type === 'spu') {
		const s: any = await Spu.findOne({ $or: [{ _id: target.id }, { udi: target.id }, { barcode: target.id }] }).select('udi').lean();
		if (!s) throw new PmInputError('No SPU with that id, UDI or barcode.');
		return { ...target, id: String(s._id), name: s.udi ?? target.name };
	}
	return target;
}

export async function savePmSchedule(id: string | null, input: Record<string, any>, actor: Actor) {
	await connectDB();
	const clean = cleanPmSchedule(input, todayKey());
	const target = await resolveTarget(clean.target);
	const assignedTo = await resolveOwner(input.assignedToId);
	const checklist = clean.checklist.map((c: any) => ({ ...c, _id: c._id ?? generateId() }));
	const by = { _id: actor._id, username: actor.username };
	if (!id) {
		const created = await PmSchedule.create({ _id: generateId(), ...clean, target, checklist, assignedTo, isActive: true, createdBy: by });
		await audit('pm_schedules', 'INSERT', String(created._id), actor, 'Maintenance schedule created', undefined, created.toObject());
		return String(created._id);
	}
	const old: any = await PmSchedule.findById(id).lean();
	if (!old) throw new PmInputError('That schedule no longer exists.');
	// An edit keeps the usage counter where it was unless the editor sent new values.
	if (clean.trigger.kind === 'usage' && old.trigger?.kind === 'usage') {
		if (input.trigger?.lastCount === undefined) clean.trigger.lastCount = old.trigger.lastCount ?? 0;
		if (input.trigger?.currentCount === undefined && clean.trigger.counter === 'manual') clean.trigger.currentCount = old.trigger.currentCount ?? 0;
	}
	const update: Record<string, any> = { $set: { ...clean, target, checklist } };
	if (assignedTo) update.$set.assignedTo = assignedTo;
	else update.$unset = { assignedTo: 1 };
	await PmSchedule.updateOne({ _id: id }, update);
	await audit('pm_schedules', 'UPDATE', id, actor, 'Maintenance schedule changed', old, { ...clean, target, checklist, assignedTo });
	return id;
}

export async function retirePmSchedule(id: string, actor: Actor) {
	await connectDB();
	const old: any = await PmSchedule.findById(id).lean();
	if (!old) throw new PmInputError('That schedule no longer exists.');
	await PmSchedule.updateOne({ _id: id }, { $set: { isActive: false } });
	await audit('pm_schedules', 'UPDATE', id, actor, 'Maintenance schedule retired', { isActive: old.isActive }, { isActive: false });
}

/** The reading of a manual usage counter (hours run, cycles) — anyone who can write to the list. */
export async function setManualCount(id: string, count: unknown, actor: Actor) {
	await connectDB();
	const n = Math.round(Number(count));
	if (!Number.isFinite(n) || n < 0) throw new PmInputError('The counter must be a number.');
	const old: any = await PmSchedule.findById(id).select('trigger').lean();
	if (!old || old.trigger?.kind !== 'usage' || old.trigger?.counter !== 'manual') throw new PmInputError('That schedule has no manual counter.');
	await PmSchedule.updateOne({ _id: id }, { $set: { 'trigger.currentCount': n } });
	await audit('pm_schedules', 'UPDATE', id, actor, 'Usage counter updated', { currentCount: old.trigger.currentCount ?? 0 }, { currentCount: n });
}

export type PmScheduleView = {
	id: string;
	title: string;
	instructions: string | null;
	target: { type: string; id: string | null; name: string | null };
	trigger: Record<string, any>;
	triggerText: string;
	statusText: string;
	dueToday: boolean;
	assignedTo: { _id: string; username: string } | null;
	checklist: { _id: string; text: string; requiresValue: boolean; unit: string | null }[];
};
export type PmOpenItem = {
	id: string;
	trackingNumber: string | null;
	title: string;
	listStatus: string;
	assignee: string | null;
	scheduleId: string;
	occurrenceDate: string;
	checklist: PmScheduleView['checklist'];
	results: ChecklistResult[];
};

export async function loadPmView(dateKey: string = todayKey()) {
	await connectDB();
	const schedules = (await PmSchedule.find({ isActive: true }).sort({ 'target.name': 1, title: 1 }).lean()) as any[];
	const readings = await loadReadings(schedules);
	const views: PmScheduleView[] = schedules.map((s) => {
		const r = readings.get(String(s._id))!;
		const due = pmDue({ _id: String(s._id), trigger: s.trigger }, dateKey, r);
		const t = s.trigger ?? {};
		const statusText =
			t.kind === 'usage'
				? r.counter == null
					? 'No counter reading'
					: `${r.counter - Number(t.lastCount ?? 0)} of ${t.every} since the last service`
				: t.kind === 'calibration_due'
					? r.hasCalibration
						? `Calibration due ${r.nextCalibrationDue}`
						: 'No calibration on record'
					: due
						? 'Due today'
						: 'Not due today';
		return {
			id: String(s._id),
			title: s.title,
			instructions: s.instructions ?? null,
			target: { type: s.target?.type ?? 'other', id: s.target?.id ?? null, name: s.target?.name ?? null },
			trigger: JSON.parse(JSON.stringify(t)),
			triggerText: describeTrigger(t),
			statusText,
			dueToday: !!due,
			assignedTo: s.assignedTo?._id ? { _id: String(s.assignedTo._id), username: String(s.assignedTo.username) } : null,
			checklist: (s.checklist ?? []).map((c: any) => ({ _id: String(c._id), text: c.text, requiresValue: !!c.requiresValue, unit: c.unit ?? null }))
		};
	});
	const byId = new Map(views.map((v) => [v.id, v]));

	const tasks = (await KanbanTask.find({ 'routine.kind': 'pm', listStatus: { $in: OPEN }, archived: { $ne: true } })
		.select('trackingNumber title listStatus assignee routine')
		.sort({ 'routine.occurrenceDate': 1, title: 1 })
		.lean()) as any[];
	const drafts = tasks.length
		? ((await PmRecord.find({ $or: tasks.map((t) => ({ scheduleId: t.routine.scheduleId, dueDate: t.routine.occurrenceDate })) })
				.select('scheduleId dueDate checklistResults')
				.lean()) as any[])
		: [];
	const draftBy = new Map(drafts.map((d) => [`${d.scheduleId}|${d.dueDate}`, d.checklistResults ?? []]));
	const openItems: PmOpenItem[] = tasks.map((t) => ({
		id: String(t._id),
		trackingNumber: t.trackingNumber ?? null,
		title: t.title,
		listStatus: t.listStatus,
		assignee: t.assignee?.username ?? null,
		scheduleId: String(t.routine.scheduleId),
		occurrenceDate: String(t.routine.occurrenceDate),
		checklist: byId.get(String(t.routine.scheduleId))?.checklist ?? [],
		results: JSON.parse(JSON.stringify(draftBy.get(`${t.routine.scheduleId}|${t.routine.occurrenceDate}`) ?? []))
	}));

	const records = (await PmRecord.find({ status: { $ne: 'draft' } }).sort({ completedAt: -1 }).limit(10).lean()) as any[];
	const history = records.map((r) => ({
		id: String(r._id),
		title: [r.title, r.target?.name].filter(Boolean).join(' — '),
		dueDate: r.dueDate,
		status: r.status as string,
		by: r.completedBy?.username ?? null,
		at: r.completedAt ? new Date(r.completedAt).toISOString() : null,
		notes: r.notes ?? null,
		wrote: [r.calibrationRecordId ? 'calibration record' : null, r.serviceRecordId ? 'service record' : null, r.equipmentUsageLogId ? 'equipment log' : null].filter(Boolean) as string[]
	}));
	return { schedules: views, openItems, history };
}

/** Pickers for the schedule editor. */
export async function loadPmOptions() {
	await connectDB();
	const [equipment, areas] = await Promise.all([
		Equipment.find({ archivedAt: null, status: { $ne: 'retired' } }).select('name equipmentType').sort({ name: 1 }).lean() as Promise<any[]>,
		CleaningArea.find({ isActive: { $ne: false } }).select('name').sort({ sortOrder: 1, name: 1 }).lean() as Promise<any[]>
	]);
	return {
		equipment: equipment.map((e) => ({ _id: String(e._id), name: String(e.name ?? e._id), equipmentType: e.equipmentType ?? null })),
		areas: areas.map((a) => ({ _id: String(a._id), name: String(a.name) }))
	};
}

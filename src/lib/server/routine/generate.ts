/**
 * Routine work generator (hub PRD 12 §6.1, §6.8): cleaning schedules, PM
 * schedules and supply targets → list items. One source of due occurrences per
 * kind; everything after that (owner pick, create, roll-over, run log) is shared.
 * The rules live in logic.ts; this file is the Mongo side.
 */
import {
	connectDB,
	CleaningArea,
	CleaningSchedule,
	CleaningRecord,
	KanbanTask,
	RoutineRoster,
	RoutineRun,
	User,
	AuditLog,
	generateId
} from '$lib/server/db';
import { expandOccurrences, describeFrequency, todayKey } from '$lib/server/cleaning/recurrence';
import { createListItem } from '$lib/server/list/service';
import { pmOccurrences, pmRecordExists, writeMissedPmRecord } from './pm.js';
import { supplyOccurrences } from './supply.js';
import { rotationOccurrences } from './stations.js';
import {
	runGenerate,
	type DueOccurrence,
	type GenerateResult,
	type GenerateStore,
	type RoutineActor,
	type RoutineKind
} from './logic.js';

export type { GenerateResult } from './logic.js';

const OPEN = ['holding', 'on_list', 'doing', 'waiting'];
const SYSTEM = { _id: 'system', username: 'system' };

export const ROUTINE_KINDS: RoutineKind[] = ['cleaning', 'pm', 'supply'];

/** Cleaning: the first source of due occurrences. PM (pm.ts) and supply (supply.ts) add one function each. */
async function cleaningOccurrences(dateKey: string): Promise<DueOccurrence[]> {
	const [schedules, areas] = await Promise.all([
		CleaningSchedule.find({ isActive: true }).lean() as Promise<any[]>,
		CleaningArea.find({}).select('name sortOrder').lean() as Promise<any[]>
	]);
	const areaById = new Map(areas.map((a) => [String(a._id), a]));
	const out: DueOccurrence[] = [];
	for (const s of schedules) {
		if (s.rotation) continue; // workstations and other rotating schedules: stations.ts (PRD 14 §5 D1)
		const hits = expandOccurrences(
			{ _id: s._id, frequency: s.frequency, startDate: s.startDate, endDate: s.endDate ?? null },
			dateKey,
			dateKey
		);
		if (hits.length !== 1) continue;
		const area = areaById.get(String(s.areaId));
		const areaName = String(area?.name ?? s.areaName ?? '').trim();
		const description = [s.instructions?.trim(), `Schedule: ${describeFrequency(s.frequency)}`, `Due ${dateKey}`]
			.filter(Boolean)
			.join('\n');
		out.push({
			scheduleId: String(s._id),
			occurrenceDate: dateKey,
			title: areaName ? `${s.title} — ${areaName}` : String(s.title),
			description,
			fixedOwnerId: s.assignedTo?._id ? String(s.assignedTo._id) : null,
			tags: s.listTags?.length ? s.listTags.map(String) : ['cleaning'],
			sort: [Number(area?.sortOrder ?? 0), areaName, String(s.title), String(s._id)]
		});
	}
	out.push(...(await rotationOccurrences(dateKey, schedules, areaById)));
	return out;
}

function mongoStore(kind: RoutineKind): GenerateStore {
	return {
		today: () => todayKey(),
		dueOccurrences: (dateKey) => (kind === 'pm' ? pmOccurrences(dateKey) : kind === 'supply' ? supplyOccurrences(dateKey) : cleaningOccurrences(dateKey)),
		itemExists: async (scheduleId, occurrenceDate) =>
			!!(await KanbanTask.exists({ 'routine.scheduleId': scheduleId, 'routine.occurrenceDate': occurrenceDate })),
		recordExists: async (scheduleId, dueDate) =>
			kind === 'pm' ? pmRecordExists(scheduleId, dueDate) : kind === 'supply' ? false : !!(await CleaningRecord.exists({ scheduleId, dueDate })),
		openItemFor: async (scheduleId, notDate) => {
			const t: any = await KanbanTask.findOne({
				'routine.scheduleId': scheduleId,
				'routine.occurrenceDate': { $ne: notDate },
				listStatus: { $in: OPEN },
				archived: { $ne: true }
			})
				.sort({ 'routine.occurrenceDate': -1 })
				.select('_id routine')
				.lean();
			return t ? { id: String(t._id), occurrenceDate: String(t.routine.occurrenceDate) } : null;
		},
		redate: async (item, occ, to) => {
			const now = new Date();
			if (kind === 'pm') {
				await writeMissedPmRecord(occ.scheduleId, item.occurrenceDate, to, occ.title);
			} else if (kind === 'cleaning') {
				// R12.1 the missed date becomes an explicit, system-written skip (left alone if a record exists).
				const schedule: any = await CleaningSchedule.findById(occ.scheduleId).select('areaId areaName title').lean();
				const res: any = await CleaningRecord.updateOne(
					{ scheduleId: occ.scheduleId, dueDate: item.occurrenceDate },
					{
						$setOnInsert: {
							_id: generateId(),
							scheduleId: occ.scheduleId,
							dueDate: item.occurrenceDate,
							areaId: schedule?.areaId,
							areaName: schedule?.areaName,
							title: schedule?.title ?? occ.title,
							status: 'skipped',
							completedBy: SYSTEM,
							completedAt: now,
							notes: `Missed — rolled into ${to}`
						}
					},
					{ upsert: true }
				);
				if (res?.upsertedCount) {
					const saved = await CleaningRecord.findOne({ scheduleId: occ.scheduleId, dueDate: item.occurrenceDate }).lean();
					await AuditLog.create({
						_id: generateId(),
						tableName: 'cleaning_records',
						recordId: String((saved as any)?._id ?? res.upsertedId),
						action: 'INSERT',
						newData: saved,
						reason: `Cleaning missed; rolled into ${to}`,
						changedBy: 'system',
						changedAt: now
					});
				}
			}
			// R12.2 same item, same owner, same status, same onListSince and rank; only the date moves.
			await KanbanTask.updateOne(
				{ _id: item.id },
				{
					$set: { 'routine.occurrenceDate': to, dueDate: new Date(`${to}T12:00:00Z`) },
					$push: {
						activityLog: {
							_id: generateId(),
							action: 'routine.redated',
							details: { from: item.occurrenceDate, to, via: 'routine' },
							createdAt: now,
							createdBy: 'system'
						}
					}
				}
			);
		},
		roster: async () => {
			const r: any = await RoutineRoster.findOne({ kind, isActive: true }).lean();
			if (!r) return null;
			return {
				id: String(r._id),
				memberIds: (r.memberIds ?? []).map(String),
				cursor: Number(r.cursor ?? 0),
				away: (r.away ?? []).map((a: any) => ({ userId: String(a.userId), from: a.from, to: a.to }))
			};
		},
		advanceCursor: async (rosterId) => {
			const before: any = await RoutineRoster.findOneAndUpdate({ _id: rosterId }, { $inc: { cursor: 1 } }).lean();
			return Number(before?.cursor ?? 0);
		},
		isActiveUser: async (userId) => {
			const u: any = await User.findById(userId).select('isActive').lean();
			return !!u && u.isActive !== false;
		},
		createItem: async (input, actor) => {
			try {
				await createListItem(input, actor);
				return 'created';
			} catch (err: any) {
				if (err?.code === 'DUPLICATE_ROUTINE' || err?.code === 11000) return 'duplicate';
				throw err;
			}
		}
	};
}

async function recordRun(kind: RoutineKind, dateKey: string, actor: RoutineActor, r: GenerateResult) {
	const now = new Date();
	await RoutineRun.updateOne(
		{ _id: `${kind}:${dateKey}` },
		{
			$setOnInsert: { kind, dateKey, firstRanAt: now },
			$set: { lastRanAt: now, skipped: r.skipped, lastBy: actor._id === 'system' ? 'cron' : actor.username, runErrors: r.errors.slice(0, 20) },
			$inc: { runs: 1, created: r.created, redated: r.redated, toHolding: r.toHolding }
		},
		{ upsert: true }
	);
}

/** Shared generator; one source of due occurrences per kind. */
export async function generate(kind: RoutineKind, dateKey: string, actor: RoutineActor): Promise<GenerateResult> {
	if (!ROUTINE_KINDS.includes(kind)) throw new Error('Unknown routine kind.');
	await connectDB();
	const result = await runGenerate(mongoStore(kind), kind, dateKey, actor);
	try {
		await recordRun(kind, dateKey, actor, result);
	} catch (err) {
		console.error('[routine] could not record the run', err);
	}
	if (result.errors.length) console.error(`[routine] ${kind} ${dateKey}: ${result.errors.length} error(s)`, result.errors);
	return result;
}

export type GenerateAllResult = GenerateResult & { byKind: Record<RoutineKind, GenerateResult> };

/**
 * Contract entry point: every kind for one day, cleaning first. The counts are
 * the sums; `byKind` has each kind's own. Idempotent: a second run for the same
 * day creates nothing and does not move any roster. One kind failing outright
 * is reported in `errors` and does not stop the others.
 */
export async function generateRoutineItems(dateKey: string, actor: RoutineActor): Promise<GenerateAllResult> {
	const total: GenerateAllResult = { created: 0, skipped: 0, redated: 0, toHolding: 0, errors: [], byKind: {} as Record<RoutineKind, GenerateResult> };
	for (const kind of ROUTINE_KINDS) {
		let r: GenerateResult;
		if (kind === 'cleaning') {
			r = await generate(kind, dateKey, actor); // a bad day (R1) throws here, before anything runs
		} else {
			try {
				r = await generate(kind, dateKey, actor);
			} catch (err: any) {
				r = { created: 0, skipped: 0, redated: 0, toHolding: 0, errors: [`${kind}: ${err?.message ?? String(err)}`] };
			}
		}
		total.byKind[kind] = r;
		total.created += r.created;
		total.skipped += r.skipped;
		total.redated += r.redated;
		total.toHolding += r.toHolding;
		total.errors.push(...r.errors);
	}
	// PRD 13 R27: each manager gets one "Clear the holding list" item while holding is not empty.
	await import('$lib/server/list/pairing').then((m) => m.ensureTriageItems(dateKey)).catch((err) => console.error('[routine] triage items failed', err));
	return total;
}

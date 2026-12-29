/** Routine rosters: who shares the work, who is away, who is next (hub PRD 12 §6.5–6.6). */
import { connectDB, RoutineRoster, RoutineRun, KanbanTask, User, AuditLog, generateId } from '$lib/server/db';
import { todayKey, addDays, isValidKey } from '$lib/server/cleaning/recurrence';
import { isAwayOn, nextUp, type RoutineKind } from './logic.js';

/** Who may edit rosters, away periods and PM / supply schedules (PRD 12 D16). */
export const ROSTER_EDIT_PERMISSION = 'cleaning:admin';

export class RosterError extends Error {
	status: number;
	constructor(message: string, status = 400) {
		super(message);
		this.status = status;
	}
}

type Actor = { _id: string; username: string };
export type RosterMember = { _id: string; username: string; displayName: string | null; isActive: boolean; awayToday: boolean; awayUntil: string | null };
export type RosterView = {
	id: string;
	kind: string;
	members: RosterMember[];
	cursor: number;
	nextUp: string[];
	nextUpId: string | null;
	away: { _id: string; userId: string; username: string; from: string; to: string; note: string | null }[];
};
export type FairnessRow = { userId: string; username: string; assigned28: number; done28: number; open: number };
export type RunView = { dateKey: string; lastRanAt: string | null; lastBy: string | null; runs: number; created: number; skipped: number; redated: number; toHolding: number; errors: string[] };
export type TodayItem = { id: string; trackingNumber: string | null; title: string; listStatus: string; scheduleId: string };
export type TodayGroup = { userId: string | null; username: string; items: TodayItem[] };

const KINDS = ['cleaning', 'pm', 'supply'];
export function checkKind(kind: unknown): RoutineKind {
	if (!KINDS.includes(kind as string)) throw new RosterError('Unknown routine kind.');
	return kind as RoutineKind;
}

function displayName(u: any): string | null {
	return [u.firstName, u.lastName].filter(Boolean).join(' ').trim() || null;
}

async function usersById(ids: string[]): Promise<Map<string, any>> {
	const users = ids.length ? ((await User.find({ _id: { $in: ids } }).select('_id username firstName lastName isActive').lean()) as any[]) : [];
	return new Map(users.map((u) => [String(u._id), u]));
}

function view(r: any, users: Map<string, any>, today: string): RosterView {
	const memberIds: string[] = (r.memberIds ?? []).map(String);
	const away = (r.away ?? []).map((a: any) => ({ _id: String(a._id), userId: String(a.userId), from: a.from, to: a.to, note: a.note ?? null }));
	const members = memberIds.map((id) => {
		const u = users.get(id);
		const current = away.filter((a: any) => a.userId === id && a.from <= today && today <= a.to).sort((a: any, b: any) => b.to.localeCompare(a.to))[0];
		return {
			_id: id,
			username: u ? String(u.username) : id,
			displayName: u ? displayName(u) : null,
			isActive: !!u && u.isActive !== false,
			awayToday: !!current,
			awayUntil: current?.to ?? null
		};
	});
	const byId = new Map(members.map((m) => [m._id, m]));
	const next = nextUp(memberIds, Number(r.cursor ?? 0), (id) => !byId.get(id)?.isActive || isAwayOn(away, id, today));
	return {
		id: String(r._id),
		kind: r.kind,
		members,
		cursor: Number(r.cursor ?? 0),
		nextUp: next.map((id) => byId.get(id)?.username ?? id),
		nextUpId: next[0] ?? null,
		away: away
			.map((a: any) => ({ ...a, username: users.get(a.userId)?.username ?? a.userId }))
			.sort((a: any, b: any) => a.from.localeCompare(b.from))
	};
}

async function viewOf(r: any): Promise<RosterView> {
	const ids = [...new Set([...(r.memberIds ?? []), ...(r.away ?? []).map((a: any) => a.userId)].map(String))];
	return view(r, await usersById(ids), todayKey());
}

export async function loadRoster(kind: RoutineKind = 'cleaning'): Promise<RosterView | null> {
	await connectDB();
	const r: any = await RoutineRoster.findOne({ kind, isActive: true }).lean();
	return r ? viewOf(r) : null;
}

async function auditRoster(recordId: string, action: string, actor: Actor, reason: string, oldData: unknown, newData: unknown) {
	await AuditLog.create({ _id: generateId(), tableName: 'routine_rosters', recordId, action, oldData, newData, reason, changedBy: actor.username, changedAt: new Date() });
}

/** R26: save the whole order. The cursor is not reset. Creates the roster when there is none. */
export async function saveRoster(kind: RoutineKind, memberIds: unknown, actor: Actor): Promise<RosterView> {
	await connectDB();
	if (!Array.isArray(memberIds) || memberIds.some((x) => typeof x !== 'string' || !x)) throw new RosterError('memberIds must be a list of user ids.');
	const ids = memberIds as string[];
	if (new Set(ids).size !== ids.length) throw new RosterError('A person can be on the roster once.');
	const users = await usersById(ids);
	for (const id of ids) if (!users.has(id)) throw new RosterError(`Unknown user: ${id}.`);

	const existing: any = await RoutineRoster.findOne({ kind, isActive: true }).lean();
	const by = { _id: actor._id, username: actor.username };
	if (!existing) {
		const created = await RoutineRoster.create({ _id: generateId(), kind, memberIds: ids, cursor: 0, isActive: true, away: [], updatedBy: by });
		await auditRoster(String(created._id), 'INSERT', actor, 'Routine roster created', undefined, { kind, memberIds: ids });
		return (await loadRoster(kind))!;
	}
	await RoutineRoster.updateOne({ _id: existing._id }, { $set: { memberIds: ids, updatedBy: by } });
	await auditRoster(String(existing._id), 'UPDATE', actor, 'Routine roster changed', { memberIds: existing.memberIds }, { memberIds: ids });
	return (await loadRoster(kind))!;
}

/** R27: add an away period; entries that ended more than 30 days ago are dropped on save. */
export async function addAway(kind: RoutineKind, input: { userId?: unknown; from?: unknown; to?: unknown; note?: unknown }, actor: Actor): Promise<RosterView> {
	await connectDB();
	const userId = String(input.userId ?? '');
	if (!isValidKey(input.from) || !isValidKey(input.to)) throw new RosterError('Dates must be YYYY-MM-DD.');
	if (input.to < input.from) throw new RosterError('The end date is before the start date.');
	const users = await usersById(userId ? [userId] : []);
	if (!users.has(userId)) throw new RosterError(`Unknown user: ${userId}.`);
	const r: any = await RoutineRoster.findOne({ kind, isActive: true }).lean();
	if (!r) throw new RosterError('No roster yet.', 404);
	const cutoff = addDays(todayKey(), -30);
	const entry = { _id: generateId(), userId, from: input.from, to: input.to, note: String(input.note ?? '').trim().slice(0, 200) || undefined };
	const away = [...(r.away ?? []).filter((a: any) => a.to >= cutoff), entry];
	await RoutineRoster.updateOne({ _id: r._id }, { $set: { away, updatedBy: { _id: actor._id, username: actor.username } } });
	await auditRoster(String(r._id), 'UPDATE', actor, 'Away period added', undefined, { away: entry });
	return (await loadRoster(kind))!;
}

export async function removeAway(kind: RoutineKind, awayId: string, actor: Actor): Promise<RosterView> {
	await connectDB();
	const r: any = await RoutineRoster.findOne({ kind, isActive: true }).lean();
	if (!r) throw new RosterError('No roster yet.', 404);
	const gone = (r.away ?? []).find((a: any) => String(a._id) === awayId);
	if (!gone) throw new RosterError('That away period is not on the roster.', 404);
	await RoutineRoster.updateOne({ _id: r._id }, { $pull: { away: { _id: awayId } }, $set: { updatedBy: { _id: actor._id, username: actor.username } } });
	await auditRoster(String(r._id), 'UPDATE', actor, 'Away period removed', { away: gone }, undefined);
	return (await loadRoster(kind))!;
}

/**
 * R24: per roster member, routine items in the last 28 lab days. A turn counts
 * for whoever the item was created for (the list.create entry), falling back to
 * the current owner.
 */
export async function loadFairness(kind: RoutineKind, roster: RosterView | null): Promise<FairnessRow[]> {
	if (!roster) return [];
	await connectDB();
	const since = addDays(todayKey(), -27);
	const tasks = (await KanbanTask.find({ 'routine.kind': kind, 'routine.occurrenceDate': { $gte: since } })
		.select('assignee listStatus activityLog.action activityLog.details')
		.lean()) as any[];
	const rows = new Map<string, FairnessRow>(roster.members.map((m) => [m.username, { userId: m._id, username: m.username, assigned28: 0, done28: 0, open: 0 }]));
	for (const t of tasks) {
		const createdFor = (t.activityLog ?? []).find((a: any) => a.action === 'list.create')?.details?.assignee;
		const row = rows.get(createdFor ?? t.assignee?.username);
		if (!row) continue;
		row.assigned28++;
		if (t.listStatus === 'done') row.done28++;
		else if (['on_list', 'doing', 'waiting'].includes(t.listStatus)) row.open++;
	}
	return [...rows.values()];
}

export async function loadRun(kind: RoutineKind, dateKey: string = todayKey()): Promise<RunView | null> {
	await connectDB();
	const r: any = await RoutineRun.findById(`${kind}:${dateKey}`).lean();
	if (!r) return null;
	return {
		dateKey: r.dateKey,
		lastRanAt: r.lastRanAt ? new Date(r.lastRanAt).toISOString() : null,
		lastBy: r.lastBy ?? null,
		runs: r.runs ?? 0,
		created: r.created ?? 0,
		skipped: r.skipped ?? 0,
		redated: r.redated ?? 0,
		toHolding: r.toHolding ?? 0,
		errors: r.runErrors ?? []
	};
}

/** Today's routine items, grouped by who has them now (holding last). */
export async function loadTodayItems(kind: RoutineKind, dateKey: string = todayKey()): Promise<TodayGroup[]> {
	await connectDB();
	const tasks = (await KanbanTask.find({ 'routine.kind': kind, 'routine.occurrenceDate': dateKey })
		.select('trackingNumber title listStatus assignee routine')
		.sort({ title: 1 })
		.lean()) as any[];
	const groups = new Map<string, TodayGroup>();
	for (const t of tasks) {
		const uid = t.assignee?._id ? String(t.assignee._id) : null;
		const key = uid ?? '';
		if (!groups.has(key)) groups.set(key, { userId: uid, username: uid ? String(t.assignee.username) : 'Holding', items: [] });
		groups.get(key)!.items.push({
			id: String(t._id),
			trackingNumber: t.trackingNumber ?? null,
			title: t.title,
			listStatus: t.listStatus ?? 'on_list',
			scheduleId: String(t.routine?.scheduleId ?? '')
		});
	}
	return [...groups.values()].sort((a, b) => (a.userId ? 0 : 1) - (b.userId ? 0 : 1) || a.username.localeCompare(b.username));
}

/** Active people not on the roster, for the Add picker. */
export async function loadCandidates(roster: RosterView | null): Promise<{ _id: string; username: string; displayName: string | null }[]> {
	await connectDB();
	const on = new Set((roster?.members ?? []).map((m) => m._id));
	const users = (await User.find({ isActive: { $ne: false } }).select('_id username firstName lastName').sort({ username: 1 }).lean()) as any[];
	return users.filter((u) => !on.has(String(u._id))).map((u) => ({ _id: String(u._id), username: String(u.username), displayName: displayName(u) }));
}


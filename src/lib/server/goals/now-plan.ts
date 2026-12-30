/**
 * The Now plan (hub PRD 23 §4): which queued tasks go onto whose list at night.
 *
 * `buildNowPlan` is pure. It proposes; nothing here writes. The plan is applied
 * through the morning review, or by a manager pressing "Fill Now Lists"
 * (applyNowPlan in service.ts). It never proposes taking anything off a list.
 */
import { connectDB, Goal, KanbanTask, User } from '$lib/server/db';
import { effectiveListStatus, isOpenStatus } from '$lib/server/list/logic';
import { checkTask, missingPhrase, type CheckableTask } from '$lib/server/list/task-standard';
import type { GoalCounts, GoalPerson, NowPlan, NowPull, NowRoom, NowUnassigned } from '$lib/shared/goals';
import type { GoalCaps } from '$lib/server/hub/settings';
import { countByStatus, goalNeedsCheck, nowLoad, planDays } from './logic.js';

export type PlanListItem = { id: string; listStatus: string; workMode: string; routine: boolean; review: boolean; goalId: string | null };
export type PlanPerson = { _id: string; username: string; items: PlanListItem[] };
export type PlanGoal = {
	id: string;
	number: string | null;
	title: string;
	rank: number;
	owner: GoalPerson | null;
	/** PRD 23 R21: the owner also does the tasks, so an unplanned task goes to the owner. */
	ownerDoesWork?: boolean;
	counts: GoalCounts;
	checks: { at?: unknown }[];
	lastTaskClosedAt: Date | string | null;
};
export type PlanTask = {
	id: string;
	trackingNumber: string | null;
	title: string;
	goalId: string | null;
	goalOrder: number;
	plannedFor: GoalPerson | null;
	workMode: string;
	/** The fields the task standard reads (title, description, done-when, estimate, steps …). */
	check: CheckableTask;
	/** Open tasks this one is blocked by, as "TASK-123" or a title. */
	blockedBy: string[];
	/** PRD 23 R9: asked for `plannedFor` during the day. */
	pending: { by: string; at: string | null } | null;
};
export type NowPlanInputs = {
	/** Active people with their open list. Anyone not here is inactive. */
	people: PlanPerson[];
	/** Open goals in Now, by rank. */
	goals: PlanGoal[];
	/** Tasks in holding under those goals. */
	queued: PlanTask[];
	/** Pending placements (R9), with or without a goal. */
	pending: PlanTask[];
};

export type NowSkip = { taskId: string; trackingNumber: string | null; title: string; goalId: string | null; reason: string };
/** PRD 23 R19: the size of what the plan gives a person, in working days. A task with no estimate counts as one day. */
export type NowDays = { userId: string; username: string; tasks: number; days: number; unestimated: number };
/** A NowPlan plus the tasks it left out and why (R6) and the days each person is given (R19). `unassigned` and `room` (R21, R23) are always there. */
export type NowPlanDetail = NowPlan & { skipped: NowSkip[]; days: NowDays[]; unassigned: NowUnassigned[]; room: NowRoom[] };

export const TOO_BIG = 'Too big for one day; needs steps.';
export const BALANCE_AGENT = 'Gives you agent work to run beside the hands-on tasks.';
export const BALANCE_HANDS_ON = 'Gives you hands-on work to do while the agent runs.';

const big = (t: CheckableTask) => {
	const over = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v > 1;
	return over(t.estimateDays) && !(Array.isArray(t.deliverables) && t.deliverables.length);
};

/** Why a queued task cannot be pulled (R6, R16), or null. `standard: false` leaves the task-standard check out (pending placements). */
export function skipReason(task: PlanTask, target: GoalPerson | null, active: ReadonlySet<string>, opts: { standard?: boolean } = {}): string | null {
	if (!target) return 'Nobody to give it to: the goal has no owner and the task is planned for no one.';
	if (!active.has(target._id)) return `${target.username || 'That person'} is not active.`;
	if (task.blockedBy.length) return `Blocked by ${task.blockedBy.join(', ')}.`;
	if (opts.standard === false) return null;
	if (big(task.check)) return TOO_BIG;
	const check = checkTask(task.check);
	if (!check.ok) return `Needs ${missingPhrase(check.missing)} first.`;
	return null;
}

export function buildNowPlan(inputs: NowPlanInputs, caps: Pick<GoalCaps, 'now'>, day: string): NowPlanDetail {
	const people = inputs.people ?? [];
	const active = new Set(people.map((p) => p._id));
	const goals = [...(inputs.goals ?? [])].sort((a, b) => a.rank - b.rank || (a.id < b.id ? -1 : 1));
	const goalById = new Map(goals.map((g) => [g.id, g]));
	const skipped: NowSkip[] = [];
	const skip = (t: PlanTask, reason: string) => skipped.push({ taskId: t.id, trackingNumber: t.trackingNumber, title: t.title, goalId: t.goalId, reason });

	// R6c: pending placements, oldest ask first. They wait for a person, not for the task standard.
	const pendingFor = new Map<string, PlanTask[]>();
	const pendingIds = new Set<string>();
	const pending = [...(inputs.pending ?? [])].sort((a, b) => String(a.pending?.at ?? '').localeCompare(String(b.pending?.at ?? '')) || (a.id < b.id ? -1 : 1));
	for (const t of pending) {
		if (pendingIds.has(t.id)) continue;
		pendingIds.add(t.id);
		const reason = skipReason(t, t.plannedFor, active, { standard: false });
		if (reason) skip(t, reason);
		else pendingFor.set(t.plannedFor!._id, [...(pendingFor.get(t.plannedFor!._id) ?? []), t]);
	}

	// Queued tasks that can be pulled, per person, per goal, in goal order.
	const eligible = new Map<string, Map<string, PlanTask[]>>();
	const unassigned: NowUnassigned[] = [];
	const queued = [...(inputs.queued ?? [])].sort((a, b) => a.goalOrder - b.goalOrder || (a.id < b.id ? -1 : 1));
	for (const t of queued) {
		if (pendingIds.has(t.id)) continue;
		const goal = t.goalId ? goalById.get(t.goalId) : undefined;
		if (!goal) continue; // not under a Now goal: not this plan's business
		// R21: owning a goal is not doing its tasks. With no planned person the task waits, unless the goal says its owner does the work.
		if (!t.plannedFor && !goal.ownerDoesWork) {
			unassigned.push({ taskId: t.id, goalId: goal.id, trackingNumber: t.trackingNumber, title: t.title });
			continue;
		}
		const target = t.plannedFor ?? goal.owner;
		const reason = skipReason(t, target, active);
		if (reason) {
			skip(t, reason);
			continue;
		}
		const mine = eligible.get(target!._id) ?? new Map<string, PlanTask[]>();
		mine.set(goal.id, [...(mine.get(goal.id) ?? []), t]);
		eligible.set(target!._id, mine);
	}

	const pulls: NowPull[] = [];
	const days: NowDays[] = [];
	const overCap: NowPlan['overCap'] = [];
	const room: NowRoom[] = [];
	for (const p of people) {
		const load = nowLoad(p.items);
		if (load > caps.now) overCap.push({ username: p.username, open: load, cap: caps.now });
		let free = Math.max(0, caps.now - load);
		const given: NowDays = { userId: p._id, username: p.username, tasks: 0, days: 0, unestimated: 0 };
		const pull = (t: PlanTask, reason: string) => {
			pulls.push({ taskId: t.id, userId: p._id, username: p.username, goalId: t.goalId, reason });
			free--;
			if (!given.tasks) days.push(given);
			given.tasks++;
			given.days = Math.round((given.days + planDays(t.check.estimateDays)) * 100) / 100;
			if (planDays(t.check.estimateDays) === 1 && !(typeof t.check.estimateDays === 'number' && t.check.estimateDays > 0)) given.unestimated++;
		};

		for (const t of pendingFor.get(p._id) ?? []) {
			if (free <= 0) break;
			pull(t, `${t.pending?.by || 'Someone'} asked for this during the day.`);
		}

		const mine = eligible.get(p._id);
		const lanes = goals.filter((g) => mine?.has(g.id)).map((g) => ({ goal: g, tasks: [...mine!.get(g.id)!] }));
		const label = (g: PlanGoal) => `Next under ${g.number ? `${g.number} ` : ''}${g.title}.`;

		// R6a: one of each kind of work, when the list has none of it.
		const open = p.items.filter((i) => isOpenStatus(i.listStatus as any));
		for (const [mode, reason] of [
			['agent', BALANCE_AGENT],
			['hands_on', BALANCE_HANDS_ON]
		] as const) {
			if (free <= 0 || open.some((i) => i.workMode === mode)) continue;
			for (const lane of lanes) {
				const at = lane.tasks.findIndex((t) => t.workMode === mode);
				if (at < 0) continue;
				pull(lane.tasks.splice(at, 1)[0], reason);
				break;
			}
		}

		// R5: one task per goal in turn, goals in rank order.
		while (free > 0 && lanes.some((l) => l.tasks.length)) {
			for (const lane of lanes) {
				if (free <= 0) break;
				const t = lane.tasks.shift();
				if (t) pull(t, label(lane.goal));
			}
		}
		// R23: who can still take work once these pulls are on their list.
		if (free > 0) room.push({ userId: p._id, username: p.username, open: caps.now - free, cap: caps.now });
	}
	// R21: in goal rank order, each goal's queue in order.
	const rankAt = new Map(goals.map((g, i) => [g.id, i]));
	unassigned.sort((a, b) => rankAt.get(a.goalId)! - rankAt.get(b.goalId)!);

	const needsCheck = goals.filter((g) => goalNeedsCheck({ status: 'open', horizon: 'now', checks: g.checks }, g.counts, g.lastTaskClosedAt)).map((g) => g.id);
	return { day, pulls, overCap, needsCheck, unassigned, room, skipped, days };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

const OPEN_LEGACY = ['captured', 'processed', 'icebox', 'ready', 'wip', 'waiting', 'blocked', 'review'];
const TASK_FIELDS =
	'trackingNumber title description status listStatus assignee archived goalId goalOrder plannedFor pendingPlacement workMode estimateDays effortDays itemType deliverables._id dor.deliverable routine review source links statusChangedAt completedDate';
const person = (p: any): GoalPerson | null => (p?._id ? { _id: String(p._id), username: String(p.username ?? '') } : null);
const closedAt = (t: any): number => new Date(t.statusChangedAt ?? t.completedDate ?? 0).getTime() || 0;

function planTask(t: any, blockedBy: string[]): PlanTask {
	return {
		id: String(t._id),
		trackingNumber: t.trackingNumber ?? null,
		title: String(t.title ?? ''),
		goalId: typeof t.goalId === 'string' && t.goalId ? t.goalId : null,
		goalOrder: typeof t.goalOrder === 'number' ? t.goalOrder : 0,
		plannedFor: person(t.plannedFor),
		workMode: t.workMode === 'agent' || t.workMode === 'hands_on' ? t.workMode : 'either',
		check: {
			title: t.title,
			description: t.description,
			dor: t.dor,
			estimateDays: t.estimateDays,
			effortDays: t.effortDays,
			itemType: t.itemType,
			deliverables: t.deliverables,
			routine: t.routine,
			review: t.review,
			source: t.source
		},
		blockedBy,
		pending: t.pendingPlacement?.at ? { by: String(t.pendingPlacement.by ?? ''), at: new Date(t.pendingPlacement.at).toISOString() } : null
	};
}

/** Everything buildNowPlan needs, read once (R4). */
export async function loadNowPlanInputs(): Promise<NowPlanInputs> {
	await connectDB();
	const users = (await User.find({ isActive: { $ne: false } }).select('_id username').sort({ username: 1 }).lean()) as any[];
	const userIds = users.map((u) => String(u._id));
	const goalDocs = (await Goal.find({ status: 'open', horizon: 'now' }).sort({ rank: 1 }).lean()) as any[];
	const goalIds = goalDocs.map((g) => String(g._id));

	const [listTasks, goalTasks, pendingTasks] = (await Promise.all([
		KanbanTask.find({ archived: { $ne: true }, status: { $in: OPEN_LEGACY }, 'assignee._id': { $in: userIds } })
			.select('status listStatus assignee workMode routine review goalId')
			.lean(),
		goalIds.length ? KanbanTask.find({ goalId: { $in: goalIds } }).select(TASK_FIELDS).lean() : [],
		KanbanTask.find({ 'pendingPlacement.at': { $exists: true }, archived: { $ne: true }, status: { $in: OPEN_LEGACY } })
			.select(TASK_FIELDS)
			.lean()
	])) as any[][];

	const itemsBy = new Map<string, PlanListItem[]>();
	for (const t of listTasks) {
		const s = effectiveListStatus(t);
		if (!isOpenStatus(s)) continue;
		const key = String(t.assignee._id);
		itemsBy.set(key, [
			...(itemsBy.get(key) ?? []),
			{ id: String(t._id), listStatus: s, workMode: t.workMode ?? 'either', routine: !!t.routine?.scheduleId, review: !!t.review?.sessionId, goalId: t.goalId ?? null }
		]);
	}

	const statuses = new Map<string, string[]>();
	const lastClosed = new Map<string, number>();
	const queuedDocs: any[] = [];
	for (const t of goalTasks) {
		const s = effectiveListStatus(t);
		const gid = String(t.goalId);
		if (t.archived && s !== 'done' && s !== 'dropped') continue;
		statuses.set(gid, [...(statuses.get(gid) ?? []), s]);
		if (s === 'done' || s === 'dropped') lastClosed.set(gid, Math.max(lastClosed.get(gid) ?? 0, closedAt(t)));
		if (s === 'holding') queuedDocs.push(t);
	}
	// A pending placement on a task that already reached its person is finished business.
	const pendingDocs = pendingTasks.filter((t) => !(t.assignee?._id && t.plannedFor?._id && String(t.assignee._id) === String(t.plannedFor._id)));

	// R6: a blocked_by link (declared here, or `blocks` declared on the other task) to a task that is still open.
	const candidates = [...queuedDocs, ...pendingDocs];
	const candidateIds = candidates.map((t) => String(t._id));
	const declared = new Map<string, string[]>();
	for (const t of candidates) {
		declared.set(String(t._id), (t.links ?? []).filter((l: any) => l?.type === 'blocked_by' && l.taskId).map((l: any) => String(l.taskId)));
	}
	const inverse = candidateIds.length
		? ((await KanbanTask.find({ links: { $elemMatch: { taskId: { $in: candidateIds }, type: 'blocks' } } })
				.select('trackingNumber title status listStatus assignee archived links')
				.lean()) as any[])
		: [];
	const blockerIds = [...new Set([...declared.values()].flat())];
	const blockers = blockerIds.length
		? ((await KanbanTask.find({ _id: { $in: blockerIds } }).select('trackingNumber title status listStatus assignee archived').lean()) as any[])
		: [];
	const stillOpen = (t: any) => !t.archived && !['done', 'dropped'].includes(effectiveListStatus(t));
	const name = (t: any) => String(t.trackingNumber || t.title || t._id);
	const openBlocker = new Map(blockers.filter(stillOpen).map((t) => [String(t._id), name(t)]));
	const blockedBy = (id: string): string[] => {
		const out = (declared.get(id) ?? []).filter((b) => openBlocker.has(b)).map((b) => openBlocker.get(b)!);
		for (const o of inverse) {
			if (stillOpen(o) && (o.links ?? []).some((l: any) => l?.type === 'blocks' && String(l.taskId) === id)) out.push(name(o));
		}
		return [...new Set(out)];
	};

	return {
		people: users.map((u) => ({ _id: String(u._id), username: String(u.username), items: itemsBy.get(String(u._id)) ?? [] })),
		goals: goalDocs.map((g) => ({
			id: String(g._id),
			number: g.number ?? null,
			title: String(g.title ?? ''),
			rank: typeof g.rank === 'number' ? g.rank : 0,
			owner: person(g.owner),
			ownerDoesWork: g.ownerDoesWork === true,
			counts: countByStatus(statuses.get(String(g._id)) ?? []),
			checks: Array.isArray(g.checks) ? g.checks : [],
			lastTaskClosedAt: lastClosed.get(String(g._id)) ? new Date(lastClosed.get(String(g._id))!) : null
		})),
		queued: queuedDocs.map((t) => planTask(t, blockedBy(String(t._id)))),
		pending: pendingDocs.map((t) => planTask(t, blockedBy(String(t._id))))
	};
}

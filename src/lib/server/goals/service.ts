/**
 * Goals (hub PRD 22) and the Now plan (hub PRD 23): the only writer of the
 * `goals` collection and of a task's goal fields (goalId, goalOrder,
 * plannedFor, horizon, laterReviewedAt).
 *
 * Only management (list:manage or an admin) creates, changes, ranks, checks and
 * closes goals. The goal's owner may also arrange the tasks under it. The check
 * is made here from the actor's roles, so every caller gets the same answer;
 * the routes add the human-only gate. Nothing here moves a task onto or off a
 * list, except a forced close (to holding) and applying the Now plan.
 */
import { connectDB, Goal, KanbanTask, PlanningDocument, User, AuditLog, generateId, nextTrackingNumber } from '$lib/server/db';
import { dateKey } from '$lib/server/cleaning/recurrence';
import { actorIsManager, assignItem, getListItem, goalOrdersFor, listPeople, type Actor, type ListItem } from '$lib/server/list/service';
import { effectiveListStatus, isOpenStatus, ListError } from '$lib/server/list/logic';
import { checkTask } from '$lib/server/list/task-standard';
import { notifyAssigned } from '$lib/server/push/notify';
import { goalCaps, writeGoalCaps, type GoalCaps } from '$lib/server/hub/settings';
import { isHorizon, type GoalCounts, type GoalTask, type GoalView, type Horizon, type NowPull } from '$lib/shared/goals';
import {
	GoalError,
	activeGoalIds,
	ownedGoalIds,
	canGoal,
	cleanGoalTitle,
	cleanNote,
	cleanOutput,
	closeEffects,
	compareGoals,
	countByStatus,
	hasBeenNow,
	sizeAccuracyOf,
	type GoalPosition,
	type SizeAccuracy,
	isFlagged,
	mergeOrder,
	nowLoad,
	orderGoalTasks,
	planChange,
	rerank,
	toGoalTask,
	toGoalView,
	type GoalAction
} from './logic.js';
import { buildNowPlan, loadNowPlanInputs, type NowPlanDetail } from './now-plan.js';

export { GoalError, goalNeedsCheck, nowLoad, isFlagged, taskDistance, sizeAccuracyOf, actualDaysOf, doingIntervals, planDays } from './logic.js';
export type { SizeAccuracy, GoalPosition } from './logic.js';
export { goalRefsFor, goalRefsByGoalIds } from './refs.js';
export { buildNowPlan, loadNowPlanInputs } from './now-plan.js';
export type { NowPlanInputs, NowPlanDetail, NowSkip, NowDays } from './now-plan.js';
export { goalCaps } from '$lib/server/hub/settings';
export type { GoalCaps } from '$lib/server/hub/settings';

const OPEN_LEGACY = ['captured', 'processed', 'icebox', 'ready', 'wip', 'waiting', 'blocked', 'review'];
const NO_ASSIGNEE = [{ assignee: { $exists: false } }, { assignee: null }, { 'assignee._id': { $exists: false } }, { 'assignee._id': null }];
export const ATTACH_MAX = 100;

type GoalActivity = 'goal.attach' | 'goal.detach' | 'goal.reorder' | 'goal.planned_for' | 'goal.horizon' | 'goal.later_reviewed';
const activity = (action: GoalActivity, details: Record<string, unknown>, actor: Actor, at: Date) => ({
	_id: generateId(),
	action,
	details: { ...details, via: 'goals' },
	createdAt: at,
	createdBy: actor.username
});

async function audit(tableName: 'goals' | 'kanban_tasks' | 'hub_settings', recordId: string, actor: Actor, newData: Record<string, unknown>, action = 'UPDATE', oldData?: Record<string, unknown>) {
	await AuditLog.create({
		_id: generateId(),
		tableName,
		recordId,
		action,
		oldData,
		newData: { ...newData, via: 'goals', actorId: actor._id },
		changedBy: actor.username,
		changedAt: new Date()
	});
}

function requireActor(actor: Actor) {
	if (!actor || !actor.username || !actor._id) throw new GoalError('INVALID_INPUT', 'An actor is required.');
}

const FORBIDDEN: Record<GoalAction, string> = {
	read: '',
	create: 'Only a manager can create a goal.',
	update: 'Only a manager can change a goal.',
	rank: 'Only a manager can rank goals.',
	close: 'Only a manager can close a goal.',
	check: 'Only a manager can check a goal.',
	caps: 'Only a manager can change the caps.',
	now_plan: 'Only a manager can see or apply the Now plan.',
	attach: 'Only a manager or the goal owner can put tasks under a goal.',
	detach: 'Only a manager or the goal owner can take a task out of a goal.',
	reorder_tasks: 'Only a manager or the goal owner can order the tasks of a goal.',
	planned_for: 'Only a manager or the goal owner can say who a task is planned for.'
};

/** Throws FORBIDDEN unless the actor may do `action` (on `goal`, when the goal's owner counts). */
async function allow(action: GoalAction, actor: Actor, goal?: any): Promise<void> {
	requireActor(actor);
	const machine = actor._id === 'system';
	const goalOwner = !!goal?.owner?._id && String(goal.owner._id) === actor._id;
	const manager = machine ? false : await actorIsManager(actor);
	if (!canGoal(action, { manager, goalOwner, machine })) throw new GoalError('FORBIDDEN', FORBIDDEN[action]);
}

async function resolveOwner(userId: unknown): Promise<{ _id: string; username: string }> {
	const key = typeof userId === 'string' ? userId.trim() : '';
	const user: any = key ? await User.findById(key).select('_id username isActive').lean() : null;
	if (!user || user.isActive === false) throw new GoalError('OWNER_INVALID', 'That person is not an active user.');
	return { _id: String(user._id), username: String(user.username) };
}

async function goalDoc(id: unknown): Promise<any> {
	const goal: any = typeof id === 'string' && id ? await Goal.findById(id).lean() : null;
	if (!goal) throw new GoalError('NOT_FOUND', 'Goal not found.');
	return goal;
}
function requireOpen(goal: any) {
	if (goal.status !== 'open') throw new GoalError('GOAL_CLOSED', 'That goal is closed.');
}

async function lastRank(horizon: Horizon, exceptId?: string): Promise<number> {
	const filter: Record<string, unknown> = { status: 'open', horizon };
	if (exceptId) filter._id = { $ne: exceptId };
	const last: any = await Goal.findOne(filter).sort({ rank: -1 }).select('rank').lean();
	return typeof last?.rank === 'number' ? last.rank : 0;
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

type Tally = { counts: GoalCounts; lastClosedAt: Date | null; /** Queued with no planned person (PRD 23 R24). */ unplanned: number };
const closedAt = (t: any): number => new Date(t.statusChangedAt ?? t.completedDate ?? 0).getTime() || 0;
/** A task counts under its goal unless it was archived while still open. */
const counted = (t: any, s: string) => !(t.archived && s !== 'done' && s !== 'dropped');

async function tallies(goalIds: string[]): Promise<Map<string, Tally>> {
	const out = new Map<string, Tally>();
	if (!goalIds.length) return out;
	const tasks = (await KanbanTask.find({ goalId: { $in: goalIds } }).select('goalId status listStatus assignee archived statusChangedAt completedDate plannedFor._id').lean()) as any[];
	const statuses = new Map<string, string[]>();
	const unplanned = new Map<string, number>();
	const last = new Map<string, number>();
	for (const t of tasks) {
		const s = effectiveListStatus(t);
		if (!counted(t, s)) continue;
		const gid = String(t.goalId);
		statuses.set(gid, [...(statuses.get(gid) ?? []), s]);
		if (s === 'holding' && !t.plannedFor?._id) unplanned.set(gid, (unplanned.get(gid) ?? 0) + 1);
		if (s === 'done' || s === 'dropped') last.set(gid, Math.max(last.get(gid) ?? 0, closedAt(t)));
	}
	for (const id of goalIds) out.set(id, { counts: countByStatus(statuses.get(id) ?? []), lastClosedAt: last.get(id) ? new Date(last.get(id)!) : null, unplanned: unplanned.get(id) ?? 0 });
	return out;
}

async function views(docs: any[]): Promise<GoalView[]> {
	if (!docs.length) return [];
	const ids = docs.map((g) => String(g._id));
	const planIds = [...new Set(docs.map((g) => g.planId).filter(Boolean).map(String))];
	const [tally, plans, caps] = await Promise.all([
		tallies(ids),
		planIds.length ? (PlanningDocument.find({ _id: { $in: planIds } }).select('title version').lean() as Promise<any[]>) : Promise.resolve([] as any[]),
		goalCaps()
	]);
	const planById = new Map(plans.map((p) => [String(p._id), { id: String(p._id), title: String(p.title ?? ''), version: p.version ?? null }]));
	const now = new Date();
	return docs.map((g) => {
		const t = tally.get(String(g._id));
		return toGoalView(g, t?.counts ?? countByStatus([]), {
			plan: g.planId ? (planById.get(String(g.planId)) ?? { id: String(g.planId), title: 'Plan', version: null }) : null,
			lastTaskClosedAt: t?.lastClosedAt ?? null,
			unassigned: t?.unplanned ?? 0,
			now,
			laterFlagDays: caps.laterFlagDays
		});
	});
}

/**
 * PRD 22 R6: goals by horizon then rank, with counts. `status` defaults to
 * open ('all' = every status; closed and dropped come newest first after the
 * open ones). `personId` keeps the goals that person owns or has tasks under.
 */
export async function listGoals(opts: { horizon?: Horizon | null; status?: 'open' | 'closed' | 'dropped' | 'all' | null; ownerId?: string | null; personId?: string | null } = {}): Promise<GoalView[]> {
	await connectDB();
	const filter: Record<string, any> = {};
	const status = opts.status ?? 'open';
	if (status !== 'all') filter.status = status;
	if (opts.horizon) filter.horizon = opts.horizon;
	if (opts.ownerId) filter['owner._id'] = String(opts.ownerId);
	if (opts.personId) {
		const pid = String(opts.personId);
		const under = (await KanbanTask.distinct('goalId', { 'assignee._id': pid, archived: { $ne: true }, goalId: { $exists: true, $ne: null } })) as string[];
		filter.$or = [{ 'owner._id': pid }, { _id: { $in: under.filter(Boolean).map(String) } }];
	}
	const docs = (await Goal.find(filter).lean()) as any[];
	const all = await views(docs);
	const open = all.filter((g) => g.status === 'open').sort(compareGoals);
	const closed = all.filter((g) => g.status !== 'open').sort((a, b) => String(b.closedAt ?? '').localeCompare(String(a.closedAt ?? '')));
	return [...open, ...closed];
}

async function viewOf(id: string): Promise<GoalView> {
	return (await views([await goalDoc(id)]))[0];
}

async function tasksOf(goalId: string): Promise<GoalTask[]> {
	const docs = (await KanbanTask.find({ goalId })
		.select('trackingNumber title description status listStatus assignee archived goalOrder plannedFor workMode estimateDays effortDays itemType deliverables._id dor.deliverable routine review source statusChangedAt completedDate')
		.lean()) as any[];
	const rows = docs
		.map((t) => ({ t, s: effectiveListStatus(t) }))
		.filter(({ t, s }) => counted(t, s))
		.map(({ t, s }) => ({
			...toGoalTask(t, s, isOpenStatus(s) || s === 'holding' ? checkTask(t).missing : []),
			closedAt: closedAt(t)
		}));
	return orderGoalTasks(rows).map(({ closedAt: _closedAt, ...task }) => task);
}

/** PRD 22 R7. */
export async function getGoal(id: string): Promise<{ goal: GoalView; tasks: GoalTask[] }> {
	await connectDB();
	const goal = await viewOf(String(id ?? ''));
	return { goal, tasks: await tasksOf(goal.id) };
}

/** Earlier plans of a goal, newest first, for the goal page ("Earlier Plans"). */
export async function goalPlanHistory(id: string): Promise<{ planId: string; title: string; version: string | null; from: string | null; to: string | null }[]> {
	await connectDB();
	const goal = await goalDoc(String(id ?? ''));
	const rows: any[] = Array.isArray(goal.planHistory) ? goal.planHistory : [];
	if (!rows.length) return [];
	const plans = (await PlanningDocument.find({ _id: { $in: rows.map((r) => String(r.planId)) } }).select('title version').lean()) as any[];
	const byId = new Map(plans.map((p) => [String(p._id), p]));
	const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
	return rows
		.map((r) => ({ planId: String(r.planId), title: String(byId.get(String(r.planId))?.title ?? 'Plan'), version: byId.get(String(r.planId))?.version ?? null, from: iso(r.from), to: iso(r.to) }))
		.reverse();
}

/** PRD 22 R22: how many open goals sit at each distance. */
export async function openGoalCounts(): Promise<Record<Horizon, number>> {
	await connectDB();
	const docs = (await Goal.find({ status: 'open' }).select('horizon').lean()) as any[];
	const out: Record<Horizon, number> = { now: 0, next: 0, later: 0 };
	for (const g of docs) out[isHorizon(g.horizon) ? (g.horizon as Horizon) : 'next']++;
	return out;
}

/** PRD 22 R20: every change to a goal's output since it was first in Now, newest first ("Output Changed"). */
export async function goalOutputHistory(id: string): Promise<{ output: string; previous: string; changedAt: string | null; changedBy: string; reason: string }[]> {
	await connectDB();
	const goal = await goalDoc(String(id ?? ''));
	return (Array.isArray(goal.outputHistory) ? goal.outputHistory : [])
		.map((r: any) => ({ output: String(r.output ?? ''), previous: String(r.previous ?? ''), changedAt: r.changedAt ? new Date(r.changedAt).toISOString() : null, changedBy: String(r.changedBy ?? ''), reason: String(r.reason ?? '') }))
		.reverse();
}

/**
 * PRD 23 R20: how estimates have held up. The median of actual over estimate for
 * the last 30 finished tasks that had both (one person's, or everyone's), and
 * the count. Above 1 = work runs longer than estimated.
 */
export async function sizeAccuracy(userId?: string | null): Promise<SizeAccuracy> {
	await connectDB();
	const filter: Record<string, any> = { status: 'done', estimateDays: { $gt: 0 }, actualDays: { $gt: 0 } };
	if (userId) filter['assignee._id'] = String(userId);
	const tasks = (await KanbanTask.find(filter).select('estimateDays actualDays completedDate statusChangedAt').sort({ completedDate: -1 }).limit(200).lean()) as any[];
	return sizeAccuracyOf(tasks.map((t) => ({ estimateDays: t.estimateDays, actualDays: t.actualDays, doneAt: t.completedDate ?? t.statusChangedAt })));
}

const LOOSE_SCAN = 2000;
/** Holding tasks with no goal, by distance, and how many of the Later ones are flagged (PRD 23 R13). */
export async function looseCounts(): Promise<{ next: number; later: number; flagged: number }> {
	await connectDB();
	const [tasks, caps] = await Promise.all([
		KanbanTask.find({ archived: { $ne: true }, status: { $in: OPEN_LEGACY }, $or: NO_ASSIGNEE, goalId: { $in: [null, ''] } })
			.select('horizon updatedAt laterReviewedAt')
			.limit(LOOSE_SCAN)
			.lean() as Promise<any[]>,
		goalCaps()
	]);
	const now = new Date();
	const out = { next: 0, later: 0, flagged: 0 };
	for (const t of tasks) {
		if (t.horizon === 'next') out.next++;
		else {
			out.later++;
			if (isFlagged({ horizon: 'later', updatedAt: t.updatedAt, laterReviewedAt: t.laterReviewedAt }, now, caps.laterFlagDays)) out.flagged++;
		}
	}
	return out;
}

export type PersonLoad = { _id: string; username: string; displayName?: string; nowLoad: number; activeGoals: number; /** Open goals they own, at any distance (PRD 23 R22). */ ownedGoals: number };
/** PRD 23 R2, R22: each active person's Now load, the Now goals they are working on and the open goals they own, for the header strip and the load line. */
export async function peopleLoad(): Promise<PersonLoad[]> {
	await connectDB();
	const people = await listPeople();
	const [tasks, goals] = (await Promise.all([
		KanbanTask.find({ archived: { $ne: true }, status: { $in: OPEN_LEGACY }, 'assignee._id': { $in: people.map((p) => p._id) } })
			.select('status listStatus assignee routine review goalId')
			.lean(),
		Goal.find({ status: 'open' }).select('owner horizon').lean()
	])) as any[][];
	const openGoals = goals.map((g) => ({ id: String(g._id), ownerId: g.owner?._id ? String(g.owner._id) : null }));
	const nowGoals = goals.filter((g) => g.horizon === 'now').map((g) => ({ id: String(g._id), ownerId: g.owner?._id ? String(g.owner._id) : null }));
	return people.map((p) => {
		const mine = tasks
			.filter((t) => String(t.assignee?._id) === p._id)
			.map((t) => ({ listStatus: effectiveListStatus(t), routine: t.routine?.scheduleId ? t.routine : null, review: t.review?.sessionId ? t.review : null, goalId: t.goalId ?? null }))
			.filter((t) => isOpenStatus(t.listStatus));
		return { ...p, nowLoad: nowLoad(mine), activeGoals: activeGoalIds(p._id, nowGoals, mine.map((t) => t.goalId)).length, ownedGoals: ownedGoalIds(p._id, openGoals).length };
	});
}

// ---------------------------------------------------------------------------
// Goal writes (management only)
// ---------------------------------------------------------------------------

async function planExists(planId: string): Promise<void> {
	const plan = await PlanningDocument.findById(planId).select('_id').lean();
	if (!plan) throw new GoalError('NOT_FOUND', 'Plan not found.');
}

/** PRD 22 R8. New goals default to Next, last in rank. */
export async function createGoal(
	input: { title: string; output?: string | null; ownerId: string; horizon?: Horizon | null; planId?: string | null; ownerDoesWork?: boolean | null },
	actor: Actor
): Promise<GoalView> {
	await connectDB();
	await allow('create', actor);
	const title = cleanGoalTitle(input?.title);
	const output = cleanOutput(input?.output);
	if (input?.horizon !== undefined && input.horizon !== null && !isHorizon(input.horizon)) throw new GoalError('INVALID_INPUT', 'Distance must be now, next or later.');
	const horizon: Horizon = input?.horizon ?? 'next';
	if (!input?.ownerId) throw new GoalError('OWNER_REQUIRED', 'A goal needs an owner.');
	const owner = await resolveOwner(input.ownerId);
	if (horizon === 'now' && !output) throw new GoalError('OUTPUT_REQUIRED', 'Say what the output is before the goal moves to Now.');
	const planId = input?.planId ? String(input.planId) : null;
	if (planId) await planExists(planId);

	let number: string | undefined;
	try {
		number = await nextTrackingNumber('goal');
	} catch (err) {
		console.error('[goals] number allocation failed, creating unnumbered', err);
	}
	const now = new Date();
	const _id = generateId();
	await Goal.create({
		_id,
		number,
		title,
		output: output ?? undefined,
		owner,
		horizon,
		rank: (await lastRank(horizon)) + 1,
		status: 'open',
		...(horizon === 'now' ? { everNow: true } : {}),
		...(input?.ownerDoesWork === true ? { ownerDoesWork: true } : {}),
		...(planId ? { planId, planSince: now } : {}),
		cycle: 1,
		createdBy: { _id: actor._id, username: actor.username }
	});
	await audit('goals', _id, actor, { event: 'goal.create', number: number ?? null, title, owner: owner.username, horizon, planId }, 'INSERT');
	return viewOf(_id);
}

/**
 * PRD 22 R9. A goal cannot be in Now without an output and an owner. A new
 * `planId` pushes the plan it replaces to planHistory (R14). `laterReviewed`
 * is "Keep" on a flagged Later goal (PRD 23 R14). Moving a goal to another
 * distance puts it last there; no task moves (PRD 23 R12).
 */
export async function updateGoal(
	id: string,
	patch: Partial<{ title: string; output: string | null; outputReason: string | null; ownerId: string; horizon: Horizon; planId: string | null; laterReviewed: boolean; ownerDoesWork: boolean }>,
	actor: Actor
): Promise<GoalView> {
	await connectDB();
	const goal = await goalDoc(id);
	await allow('update', actor, goal);
	requireOpen(goal);
	const now = new Date();
	const $set: Record<string, unknown> = {};
	const $unset: Record<string, ''> = {};
	const $push: Record<string, unknown> = {};
	const changed: Record<string, unknown> = {};
	const old: Record<string, unknown> = {};

	if (patch?.title !== undefined) {
		const t = cleanGoalTitle(patch.title);
		if (t !== goal.title) {
			old.title = goal.title;
			changed.title = $set.title = t;
		}
	}
	let output: string | null = typeof goal.output === 'string' && goal.output.trim() ? goal.output : null;
	if (patch?.output !== undefined) {
		const next = cleanOutput(patch.output);
		if (next !== output) {
			// PRD 22 R20: the deliverable does not evolve, the path does. Once the goal has been in Now,
			// changing what "done" means needs a reason, and the old wording is kept.
			if (hasBeenNow(goal)) {
				const reason = cleanNote(patch.outputReason);
				if (!reason) throw new GoalError('OUTPUT_REASON_REQUIRED', 'This goal has been in Now. Say why its output is changing.');
				$push.outputHistory = { output: next ?? '', previous: output ?? '', changedAt: now, changedBy: actor.username, reason };
				changed.outputReason = reason;
			}
			old.output = output;
			changed.output = next;
			if (next) $set.output = next;
			else $unset.output = '';
			output = next;
		}
	}
	let owner = goal.owner?._id ? goal.owner : null;
	if (patch?.ownerId !== undefined) {
		if (!patch.ownerId) throw new GoalError('OWNER_REQUIRED', 'A goal needs an owner.');
		const next = await resolveOwner(patch.ownerId);
		if (next._id !== String(owner?._id ?? '')) {
			old.owner = owner?.username ?? null;
			changed.owner = next.username;
			$set.owner = next;
			owner = next;
		}
	}
	let horizon: Horizon = isHorizon(goal.horizon) ? goal.horizon : 'next';
	if (patch?.horizon !== undefined) {
		if (!isHorizon(patch.horizon)) throw new GoalError('INVALID_INPUT', 'Distance must be now, next or later.');
		if (patch.horizon !== horizon) {
			old.horizon = horizon;
			changed.horizon = $set.horizon = patch.horizon;
			$set.rank = (await lastRank(patch.horizon, String(goal._id))) + 1;
			if (patch.horizon === 'now') $set.everNow = true;
			horizon = patch.horizon;
		}
	}
	if (horizon === 'now') {
		if (!output) throw new GoalError('OUTPUT_REQUIRED', 'Say what the output is before the goal moves to Now.');
		if (!owner) throw new GoalError('OWNER_REQUIRED', 'Give the goal an owner before it moves to Now.');
	}
	if (patch?.planId !== undefined) {
		const nextPlan = patch.planId ? String(patch.planId) : null;
		const change = planChange(goal, nextPlan, now);
		if (change) {
			if (nextPlan) await planExists(nextPlan);
			old.planId = goal.planId ?? null;
			changed.planId = change.planId;
			if (change.planId) {
				$set.planId = change.planId;
				$set.planSince = change.planSince;
			} else {
				$unset.planId = '';
				$unset.planSince = '';
			}
			if (change.push) $push.planHistory = change.push;
		}
	}
	if (patch?.laterReviewed === true) changed.laterReviewed = $set.laterReviewedAt = now;
	// PRD 23 R21: whether an unplanned task falls to the owner. No task moves; the next plan reads it.
	if (patch?.ownerDoesWork !== undefined && patch.ownerDoesWork !== null) {
		if (typeof patch.ownerDoesWork !== 'boolean') throw new GoalError('INVALID_INPUT', 'ownerDoesWork must be true or false.');
		if (patch.ownerDoesWork !== (goal.ownerDoesWork === true)) {
			old.ownerDoesWork = goal.ownerDoesWork === true;
			changed.ownerDoesWork = $set.ownerDoesWork = patch.ownerDoesWork;
		}
	}

	if (!Object.keys(changed).length) return viewOf(String(goal._id));
	const update: Record<string, unknown> = {};
	if (Object.keys($set).length) update.$set = $set;
	if (Object.keys($unset).length) update.$unset = $unset;
	if (Object.keys($push).length) update.$push = $push;
	await Goal.updateOne({ _id: goal._id }, update);
	await audit('goals', String(goal._id), actor, { event: 'goal.update', ...changed }, 'UPDATE', old);
	return viewOf(String(goal._id));
}

/** PRD 22 R10: rewrite rank 1..n for one horizon. Ids that are not open goals there are ignored; goals left out keep their order after the listed ones. */
export async function reorderGoals(horizon: Horizon, orderedIds: string[], actor: Actor): Promise<GoalView[]> {
	await connectDB();
	await allow('rank', actor);
	if (!isHorizon(horizon)) throw new GoalError('INVALID_INPUT', 'Distance must be now, next or later.');
	if (!Array.isArray(orderedIds)) throw new GoalError('INVALID_INPUT', 'orderedIds must be a list of goal ids.');
	const docs = (await Goal.find({ status: 'open', horizon }).select('rank').lean()) as any[];
	const current = docs.map((g) => ({ id: String(g._id), rank: typeof g.rank === 'number' ? g.rank : 0 }));
	const changes = rerank(current, orderedIds);
	if (changes.length) {
		await Goal.bulkWrite(
			changes.map((c) => ({ updateOne: { filter: { _id: c.id }, update: { $set: { rank: c.rank } } } })),
			{ ordered: false, timestamps: false } as any // order is presentation: a goal does not look "touched" because a neighbour moved
		);
		const before = [...current].sort((a, b) => a.rank - b.rank).map((g) => g.id);
		await audit('goals', horizon, actor, { event: 'goal.reorder', horizon, order: mergeOrder(before, orderedIds) }, 'UPDATE', { order: before });
	}
	return listGoals({ horizon, status: 'open' });
}

/**
 * PRD 22 R13. Refused while tasks are on lists (TASKS_OPEN, with the tasks)
 * unless forced: then those tasks go to holding with no goal as loose Next
 * items. Queued tasks become loose Later items. Closed tasks keep the goal.
 */
export async function closeGoal(id: string, input: { outcome: 'met' | 'dropped'; note?: string | null; force?: boolean }, actor: Actor): Promise<GoalView> {
	await connectDB();
	const goal = await goalDoc(id);
	await allow('close', actor, goal);
	requireOpen(goal);
	if (input?.outcome !== 'met' && input?.outcome !== 'dropped') throw new GoalError('INVALID_INPUT', "Outcome must be 'met' or 'dropped'.");
	const note = cleanNote(input.note);
	const gid = String(goal._id);
	const docs = (await KanbanTask.find({ goalId: gid, archived: { $ne: true } }).select('trackingNumber title status listStatus assignee').lean()) as any[];
	const rows = docs.map((t) => ({ id: String(t._id), listStatus: effectiveListStatus(t), doc: t }));
	const plan = closeEffects(rows, input.force === true);
	if (plan.blocked.length) {
		const err = new GoalError('TASKS_OPEN', `${plan.blocked.length} ${plan.blocked.length === 1 ? 'task is' : 'tasks are'} still on a list. Finish or move them, or close anyway.`);
		err.tasks = rows
			.filter((r) => plan.blocked.includes(r.id))
			.map((r) => ({ id: r.id, trackingNumber: r.doc.trackingNumber ?? null, title: String(r.doc.title ?? ''), assignee: r.doc.assignee?.username ?? null }));
		throw err;
	}
	const now = new Date();
	const details = { goalId: gid, number: goal.number ?? null, reason: 'goal closed' };
	for (const e of plan.effects) {
		// A task on a list leaves it the way any task does, so the list's own record is kept.
		if (e.effect === 'loose_next') await assignItem(e.taskId, null, actor);
		await KanbanTask.updateOne(
			{ _id: e.taskId },
			{
				$set: { horizon: e.effect === 'loose_next' ? 'next' : 'later' },
				$unset: { goalId: '', goalOrder: '', plannedFor: '', pendingPlacement: '' },
				$push: { activityLog: activity('goal.detach', details, actor, now) }
			}
		);
		await audit('kanban_tasks', e.taskId, actor, { event: 'goal.detach', ...details, horizon: e.effect === 'loose_next' ? 'next' : 'later' }, 'UPDATE', { goalId: gid });
	}
	const status = input.outcome === 'met' ? 'closed' : 'dropped';
	const update: Record<string, unknown> = { $set: { status, closedAt: now, closedBy: actor.username, ...(note ? { closeNote: note } : {}) } };
	if (input.outcome === 'met') update.$push = { checks: { at: now, by: actor.username, outcome: 'met', note } };
	await Goal.updateOne({ _id: goal._id }, update);
	await audit('goals', gid, actor, { event: 'goal.close', outcome: input.outcome, note, forced: input.force === true, released: plan.effects.length }, 'UPDATE', { status: 'open' });
	return viewOf(gid);
}

/**
 * PRD 22 R14: what management answers when a goal's tasks ran out and the
 * output is not there yet. `new_plan` starts the next cycle; the new plan is
 * attached afterwards with updateGoal({ planId }).
 */
export async function recordGoalCheck(id: string, input: { outcome: 'more_tasks' | 'new_plan'; note?: string | null }, actor: Actor): Promise<GoalView> {
	await connectDB();
	const goal = await goalDoc(id);
	await allow('check', actor, goal);
	requireOpen(goal);
	if (input?.outcome !== 'more_tasks' && input?.outcome !== 'new_plan') {
		throw new GoalError('INVALID_INPUT', "Outcome must be 'more_tasks' or 'new_plan'. To say the output is there, close the goal as met.");
	}
	const note = cleanNote(input.note);
	const now = new Date();
	const update: Record<string, unknown> = { $push: { checks: { at: now, by: actor.username, outcome: input.outcome, note } } };
	if (input.outcome === 'new_plan') update.$inc = { cycle: 1 };
	await Goal.updateOne({ _id: goal._id }, update);
	await audit('goals', String(goal._id), actor, { event: 'goal.check', outcome: input.outcome, note, cycle: (goal.cycle ?? 1) + (input.outcome === 'new_plan' ? 1 : 0) });
	return viewOf(String(goal._id));
}

/** PRD 23 R1: change the soft caps (management). */
export async function setGoalCaps(patch: Partial<Record<keyof GoalCaps, unknown>>, actor: Actor): Promise<GoalCaps> {
	await connectDB();
	await allow('caps', actor);
	const before = await goalCaps();
	const caps = await writeGoalCaps(patch);
	if (!caps) throw new GoalError('INVALID_INPUT', 'Caps are whole numbers: Now 1–30, active goals 1–20, flag days 1–3650, goal count advice 1–200.');
	await audit('hub_settings', 'hub', actor, { event: 'goal.caps', ...caps }, 'UPDATE', before);
	return caps;
}

// ---------------------------------------------------------------------------
// Tasks under a goal (management, or the goal's owner)
// ---------------------------------------------------------------------------

/**
 * PRD 22 R11: put tasks under a goal. Does not move a task on or off anyone's list.
 * R21: `position: 'end'` (default) follows the tasks already there; `'front'` puts
 * them first in the goal's queue, in the order given, so they are pulled next.
 */
export async function attachTasks(goalId: string, taskIds: string[], actor: Actor, opts: { position?: GoalPosition | null } = {}): Promise<{ goal: GoalView; tasks: GoalTask[] }> {
	await connectDB();
	const goal = await goalDoc(goalId);
	await allow('attach', actor, goal);
	requireOpen(goal);
	const ids = [...new Set((Array.isArray(taskIds) ? taskIds : []).filter((x) => typeof x === 'string' && x))];
	if (!ids.length) throw new GoalError('INVALID_INPUT', 'Pick at least one task.');
	if (ids.length > ATTACH_MAX) throw new GoalError('INVALID_INPUT', `Attach at most ${ATTACH_MAX} tasks at a time.`);
	const gid = String(goal._id);
	const docs = (await KanbanTask.find({ _id: { $in: ids } }).select('goalId goalOrder archived').lean()) as any[];
	const byId = new Map(docs.map((t) => [String(t._id), t]));
	const missing = ids.filter((x) => !byId.has(x));
	if (missing.length) throw new GoalError('NOT_FOUND', `Task not found: ${missing.join(', ')}.`);
	if (opts.position !== undefined && opts.position !== null && opts.position !== 'front' && opts.position !== 'end') throw new GoalError('INVALID_INPUT', "position must be 'front' or 'end'.");
	const position: GoalPosition = opts.position === 'front' ? 'front' : 'end';
	// At the end, a task already there is left alone (asking twice changes nothing). To the front, it is moved up.
	const joining = ids.filter((id) => position === 'front' || String(byId.get(id).goalId ?? '') !== gid);
	const orders = joining.length ? await goalOrdersFor(gid, position, joining.length) : [];
	const now = new Date();
	for (const [i, id] of joining.entries()) {
		const t = byId.get(id);
		const order = orders[i];
		if (String(t.goalId ?? '') === gid && t.goalOrder === order) continue;
		const details = { goalId: gid, number: goal.number ?? null, title: goal.title, from: t.goalId ?? null, ...(position === 'front' ? { position } : {}) };
		await KanbanTask.updateOne({ _id: id }, { $set: { goalId: gid, goalOrder: order }, $unset: { horizon: '' }, $push: { activityLog: activity('goal.attach', details, actor, now) } });
		await audit('kanban_tasks', id, actor, { event: 'goal.attach', ...details }, 'UPDATE', { goalId: t.goalId ?? null });
	}
	return getGoal(gid);
}

/** PRD 22 R11: take a task out of its goal. It stays where it is: on its list, or in holding as loose Later work. */
export async function detachTask(taskId: string, actor: Actor): Promise<{ goal: GoalView; tasks: GoalTask[] } | null> {
	await connectDB();
	const task: any = await KanbanTask.findById(String(taskId ?? '')).select('goalId').lean();
	if (!task) throw new GoalError('NOT_FOUND', 'Task not found.');
	if (!task.goalId) {
		requireActor(actor);
		return null;
	}
	const gid = String(task.goalId);
	const goal: any = await Goal.findById(gid).lean();
	await allow('detach', actor, goal);
	const now = new Date();
	const details = { goalId: gid, number: goal?.number ?? null, title: goal?.title ?? null };
	await KanbanTask.updateOne({ _id: task._id }, { $unset: { goalId: '', goalOrder: '' }, $push: { activityLog: activity('goal.detach', details, actor, now) } });
	await audit('kanban_tasks', String(task._id), actor, { event: 'goal.detach', ...details }, 'UPDATE', { goalId: gid });
	return goal ? getGoal(gid) : null;
}

/** PRD 22 R11: the order of a goal's open tasks. Ids that are not open tasks of the goal are ignored; tasks left out keep their order after the listed ones. */
export async function reorderGoalTasks(goalId: string, orderedTaskIds: string[], actor: Actor): Promise<{ tasks: GoalTask[] }> {
	await connectDB();
	const goal = await goalDoc(goalId);
	await allow('reorder_tasks', actor, goal);
	if (!Array.isArray(orderedTaskIds)) throw new GoalError('INVALID_INPUT', 'orderedTaskIds must be a list of task ids.');
	const gid = String(goal._id);
	const docs = (await KanbanTask.find({ goalId: gid, archived: { $ne: true } }).select('status listStatus assignee goalOrder').lean()) as any[];
	const open = docs
		.filter((t) => !['done', 'dropped'].includes(effectiveListStatus(t)))
		.map((t) => ({ id: String(t._id), rank: typeof t.goalOrder === 'number' ? t.goalOrder : 0 }));
	const changes = rerank(open, orderedTaskIds);
	const first = orderedTaskIds.find((x) => open.some((t) => t.id === x));
	if (changes.length && first) {
		const now = new Date();
		const before = [...open].sort((a, b) => a.rank - b.rank).map((t) => t.id);
		const after = mergeOrder(before, orderedTaskIds);
		const ops: any[] = changes.map((c) => ({ updateOne: { filter: { _id: c.id }, update: { $set: { goalOrder: c.rank } } } }));
		ops.push({ updateOne: { filter: { _id: first }, update: { $push: { activityLog: activity('goal.reorder', { goalId: gid, count: after.length, position: after.indexOf(first) + 1 }, actor, now) } } } });
		await KanbanTask.bulkWrite(ops, { ordered: false, timestamps: false } as any);
		await audit('kanban_tasks', first, actor, { event: 'goal.reorder', goalId: gid, order: after }, 'UPDATE', { order: before });
	}
	return { tasks: await tasksOf(gid) };
}

/**
 * PRD 22 R11: who a task goes to when it is pulled onto a list. `null` = nobody
 * yet: it waits as "Needs A Person" (PRD 23 R21), or goes to the owner when the
 * goal has `ownerDoesWork`. For a task under a goal: management or the goal's owner. For
 * a task with no goal: management.
 */
export async function setPlannedFor(taskId: string, userId: string | null, actor: Actor): Promise<ListItem> {
	await connectDB();
	const task: any = await KanbanTask.findById(String(taskId ?? '')).select('goalId plannedFor').lean();
	if (!task) throw new GoalError('NOT_FOUND', 'Task not found.');
	const goal: any = task.goalId ? await Goal.findById(String(task.goalId)).select('owner').lean() : null;
	await allow('planned_for', actor, goal);
	const next = userId ? await resolveOwner(userId) : null;
	const before = task.plannedFor?._id ? String(task.plannedFor._id) : null;
	if ((next?._id ?? null) !== before) {
		const now = new Date();
		const details = { to: next?.username ?? null, from: task.plannedFor?.username ?? null };
		await KanbanTask.updateOne(
			{ _id: task._id },
			{ ...(next ? { $set: { plannedFor: next } } : { $unset: { plannedFor: '', pendingPlacement: '' } }), $push: { activityLog: activity('goal.planned_for', details, actor, now) } }
		);
		await audit('kanban_tasks', String(task._id), actor, { event: 'goal.planned_for', ...details });
	}
	return getListItem(String(task._id));
}

export const PLANNED_FOR_MAX = 100;
/**
 * PRD 23 R24: "Planned For" on several queued tasks of one goal at once.
 * Management or the goal's owner. Every id must be a task under this goal;
 * nothing is written unless all of them are.
 */
export async function setPlannedForMany(goalId: string, taskIds: unknown, userId: string | null, actor: Actor): Promise<{ goal: GoalView; tasks: GoalTask[] }> {
	await connectDB();
	const goal = await goalDoc(goalId);
	await allow('planned_for', actor, goal);
	requireOpen(goal);
	const ids = Array.isArray(taskIds) ? [...new Set(taskIds.filter((t): t is string => typeof t === 'string' && !!t))] : [];
	if (!ids.length || ids.length > PLANNED_FOR_MAX) throw new GoalError('INVALID_INPUT', `Name 1 to ${PLANNED_FOR_MAX} tasks.`);
	if (userId !== null && typeof userId !== 'string') throw new GoalError('INVALID_INPUT', 'userId must be a person or null.');
	if (userId) await resolveOwner(userId);
	const under = (await KanbanTask.find({ _id: { $in: ids }, goalId: String(goal._id) }).select('_id').lean()) as any[];
	if (under.length !== ids.length) throw new GoalError('INVALID_INPUT', 'Every task must be under this goal.');
	for (const id of ids) await setPlannedFor(id, userId || null, actor);
	return getGoal(String(goal._id));
}

/** A task's goal from the item page or a tool: a goal id attaches (or moves) it, null detaches it. */
export async function setTaskGoal(taskId: string, goalId: string | null, actor: Actor): Promise<ListItem> {
	if (goalId) await attachTasks(goalId, [taskId], actor);
	else await detachTask(taskId, actor);
	return getListItem(String(taskId));
}

/** PRD 22 R3: the distance of a loose task (in holding, no goal). Saying what is Next is management's call. */
export async function setTaskHorizon(taskId: string, horizon: 'next' | 'later', actor: Actor): Promise<ListItem> {
	await connectDB();
	requireActor(actor);
	if (horizon !== 'next' && horizon !== 'later') throw new GoalError('INVALID_INPUT', "A loose task is 'next' or 'later'. Now means it is on someone's list.");
	if (actor._id === 'system' || !(await actorIsManager(actor))) throw new GoalError('FORBIDDEN', 'Only a manager can move loose work between Next and Later.');
	const task: any = await KanbanTask.findById(String(taskId ?? '')).select('goalId horizon').lean();
	if (!task) throw new GoalError('NOT_FOUND', 'Task not found.');
	if (task.goalId) throw new GoalError('INVALID_INPUT', 'That task sits under a goal and follows the goal’s distance.');
	const before = task.horizon === 'next' ? 'next' : 'later';
	if (before !== horizon) {
		const now = new Date();
		await KanbanTask.updateOne({ _id: task._id }, { $set: { horizon }, $push: { activityLog: activity('goal.horizon', { from: before, to: horizon }, actor, now) } });
		await audit('kanban_tasks', String(task._id), actor, { event: 'goal.horizon', horizon }, 'UPDATE', { horizon: before });
	}
	return getListItem(String(task._id));
}

/** PRD 23 R14: "Keep" on a flagged Later task. Anyone who can write the list may say it stays. */
export async function markLaterReviewed(taskId: string, actor: Actor): Promise<ListItem> {
	await connectDB();
	requireActor(actor);
	const task: any = await KanbanTask.findById(String(taskId ?? '')).select('_id').lean();
	if (!task) throw new GoalError('NOT_FOUND', 'Task not found.');
	const now = new Date();
	await KanbanTask.updateOne({ _id: task._id }, { $set: { laterReviewedAt: now }, $push: { activityLog: activity('goal.later_reviewed', {}, actor, now) } });
	await audit('kanban_tasks', String(task._id), actor, { event: 'goal.later_reviewed' });
	return getListItem(String(task._id));
}

// ---------------------------------------------------------------------------
// The Now plan (PRD 23 R6d, R6e)
// ---------------------------------------------------------------------------

/** The plan for `day` (default: the lab day today), not applied. */
export async function nowPlan(day: string = dateKey(new Date())): Promise<NowPlanDetail> {
	return buildNowPlan(await loadNowPlanInputs(), await goalCaps(), day);
}

/** R6e: the plan, for management. */
export async function readNowPlan(actor: Actor, day?: string): Promise<NowPlanDetail> {
	await connectDB();
	await allow('now_plan', actor);
	return nowPlan(day);
}

/**
 * R6d "Fill Now Lists": build the plan and apply every pull with
 * assignItem(taskId, userId, actor). The task keeps its goal. One pull failing
 * does not stop the rest; each person is told once.
 */
export async function applyNowPlan(actor: Actor): Promise<{ plan: NowPlanDetail; applied: NowPull[]; failed: { taskId: string; error: string }[] }> {
	await connectDB();
	await allow('now_plan', actor);
	const plan = await nowPlan();
	const applied: NowPull[] = [];
	const failed: { taskId: string; error: string }[] = [];
	const given = new Map<string, ListItem[]>();
	for (const pull of plan.pulls) {
		try {
			const bucket = given.get(pull.userId) ?? [];
			given.set(pull.userId, bucket);
			await assignItem(pull.taskId, pull.userId, actor, { given: bucket, manager: true });
			applied.push(pull);
		} catch (e) {
			if (!(e instanceof ListError)) console.error('[goals] now plan pull failed', e);
			failed.push({ taskId: pull.taskId, error: e instanceof ListError ? e.message : 'Something went wrong. Try again.' });
		}
	}
	for (const [userId, items] of given) await notifyAssigned(userId, items, actor._id);
	await audit('goals', `now-plan:${plan.day}`, actor, { event: 'now_plan.apply', day: plan.day, applied: applied.length, failed: failed.length, pulls: applied.map((p) => ({ taskId: p.taskId, userId: p.userId })) });
	return { plan, applied, failed };
}

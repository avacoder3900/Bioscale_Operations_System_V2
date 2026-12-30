/**
 * Pure parts of goals (hub PRD 22, 23): no database, no SvelteKit imports.
 * service.ts does the reads and writes around these.
 */
import {
	GOAL_NOTE_MAX,
	GOAL_OUTPUT_MAX,
	GOAL_TITLE_MAX,
	isHorizon,
	type GoalCheck,
	type GoalCheckOutcome,
	type GoalCounts,
	type GoalPerson,
	type GoalRef,
	type GoalStatus,
	type GoalTask,
	type GoalView,
	type Horizon
} from '$lib/shared/goals';

export type GoalErrorCode =
	| 'NOT_FOUND'
	| 'INVALID_INPUT'
	| 'FORBIDDEN'
	| 'TITLE_REQUIRED'
	| 'OUTPUT_REQUIRED'
	| 'OUTPUT_REASON_REQUIRED'
	| 'OWNER_REQUIRED'
	| 'OWNER_INVALID'
	| 'TASKS_OPEN'
	| 'GOAL_CLOSED';

/** `code` is for callers to branch on; `status` is the HTTP status the API answers with. */
export class GoalError extends Error {
	code: GoalErrorCode;
	status: number;
	/** TASKS_OPEN carries the tasks still on lists. */
	tasks?: { id: string; trackingNumber: string | null; title: string; assignee: string | null }[];
	constructor(code: GoalErrorCode, message: string) {
		super(message);
		this.name = 'GoalError';
		this.code = code;
		this.status = code === 'NOT_FOUND' ? 404 : code === 'FORBIDDEN' ? 403 : code === 'TASKS_OPEN' || code === 'GOAL_CLOSED' ? 409 : 400;
	}
}

export const GOAL_TITLE_MESSAGE = `Give the goal a short title (1–${GOAL_TITLE_MAX} characters).`;

/** Trimmed title with inner whitespace collapsed, or a GoalError. 3–9 words is advice, not a rule (R8). */
export function cleanGoalTitle(raw: unknown): string {
	const t = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
	if (!t || t.length > GOAL_TITLE_MAX) throw new GoalError('TITLE_REQUIRED', GOAL_TITLE_MESSAGE);
	return t;
}

/** The output text, or null when empty. Too long is refused, not cut: it is what "done" means. */
export function cleanOutput(raw: unknown): string | null {
	if (raw === null || raw === undefined) return null;
	if (typeof raw !== 'string') throw new GoalError('INVALID_INPUT', 'The output must be text.');
	const t = raw.trim();
	if (t.length > GOAL_OUTPUT_MAX) throw new GoalError('INVALID_INPUT', `Keep the output to ${GOAL_OUTPUT_MAX} characters.`);
	return t || null;
}

export function cleanNote(raw: unknown): string | null {
	const t = typeof raw === 'string' ? raw.trim().slice(0, GOAL_NOTE_MAX) : '';
	return t || null;
}

// ---------------------------------------------------------------------------
// Distance (PRD 22 R3)
// ---------------------------------------------------------------------------

/**
 * A task's distance, worked out and never stored twice.
 * On someone's list → now. In holding with a goal → the goal's horizon. In
 * holding with no goal → its own horizon, default later (the `on-ice` tag also
 * reads as later, PRD 23 R15: it is the default). A closed task has none.
 */
export function taskDistance(listStatus: string, goalHorizon: Horizon | null | undefined, ownHorizon?: unknown): Horizon | null {
	if (listStatus === 'on_list' || listStatus === 'doing' || listStatus === 'waiting') return 'now';
	if (listStatus !== 'holding') return null;
	if (goalHorizon && isHorizon(goalHorizon)) return goalHorizon;
	return ownHorizon === 'next' ? 'next' : 'later';
}

// ---------------------------------------------------------------------------
// Counts, the check, flags
// ---------------------------------------------------------------------------

export const EMPTY_COUNTS: GoalCounts = { queued: 0, onLists: 0, doing: 0, waiting: 0, done: 0, dropped: 0 };

/** Counts from the list statuses of a goal's tasks. */
export function countByStatus(statuses: readonly string[]): GoalCounts {
	const c: GoalCounts = { ...EMPTY_COUNTS };
	for (const s of statuses) {
		if (s === 'holding') c.queued++;
		else if (s === 'on_list' || s === 'doing' || s === 'waiting') {
			c.onLists++;
			if (s === 'doing') c.doing++;
			if (s === 'waiting') c.waiting++;
		} else if (s === 'done') c.done++;
		else if (s === 'dropped') c.dropped++;
	}
	return c;
}

const ms = (v: unknown): number => {
	if (!v) return 0;
	const t = v instanceof Date ? v.getTime() : new Date(v as string).getTime();
	return Number.isNaN(t) ? 0 : t;
};

/**
 * PRD 22 R15: open, in Now, nothing queued and nothing on a list, and no check
 * recorded since the last task under it closed. `lastTaskClosedAt` is when that
 * was (the service knows; a goal read from the API carries `needsCheck` already).
 * A goal that never had a task closed is new, not finished: it needs no check.
 * Without that time, any recorded check counts as the answer.
 */
export function goalNeedsCheck(
	goal: { status?: unknown; horizon?: unknown; checks?: readonly { at?: unknown }[] | null; lastTaskClosedAt?: unknown },
	counts: Pick<GoalCounts, 'queued' | 'onLists'>,
	lastTaskClosedAt: Date | string | null | undefined = goal?.lastTaskClosedAt as any
): boolean {
	if (!goal || goal.status !== 'open' || goal.horizon !== 'now') return false;
	if (counts.queued + counts.onLists !== 0) return false;
	const lastCheck = Math.max(0, ...(goal.checks ?? []).map((c) => ms(c?.at)));
	// A goal that has never had a task closed is new, not finished: nothing to check yet.
	if (!lastCheck) return ms(lastTaskClosedAt) > 0;
	return ms(lastTaskClosedAt) > lastCheck;
}

/**
 * PRD 23 R13: in Later, open, and untouched for longer than the limit. Worked
 * out on read; nothing is ever dropped or closed by age.
 */
export function isFlagged(
	x: { horizon?: unknown; open?: boolean; updatedAt?: unknown; laterReviewedAt?: unknown },
	now: Date,
	laterFlagDays: number
): boolean {
	if (x.horizon !== 'later' || x.open === false) return false;
	const touched = Math.max(ms(x.updatedAt), ms(x.laterReviewedAt));
	if (!touched) return false;
	return now.getTime() - touched > laterFlagDays * 86400000;
}

/**
 * PRD 23 R2: what counts toward the Now cap. On list or doing; not routine
 * items, not review items, not waiting items.
 */
export function nowLoad(items: readonly { listStatus: string; routine?: unknown; review?: unknown }[]): number {
	return items.filter((i) => (i.listStatus === 'on_list' || i.listStatus === 'doing') && !i.routine && !i.review).length;
}

/**
 * PRD 23 R22 (replaces R3): a person's active goals = open goals in Now that
 * they have a task from on their list (on_list, doing or waiting). Owning a goal
 * is not working on it: a goal they own with none of their own tasks does not
 * count toward `activeGoalCap`. `userId` and `ownerId` are no longer read.
 */
export function activeGoalIds(
	_userId: string,
	nowGoals: readonly { id: string; ownerId?: string | null }[],
	listGoalIds: readonly (string | null | undefined)[]
): string[] {
	const onList = new Set(listGoalIds.filter(Boolean) as string[]);
	return nowGoals.filter((g) => onList.has(g.id)).map((g) => g.id);
}

/** PRD 23 R22: the goals a person owns ("Owns 10"), shown apart from the ones they are working on. */
export function ownedGoalIds(userId: string, goals: readonly { id: string; ownerId: string | null }[]): string[] {
	return goals.filter((g) => !!userId && g.ownerId === userId).map((g) => g.id);
}

/** PRD 23 R21, R24: is this queued task waiting for a manager to name a person? */
export function needsPerson(task: { listStatus: string; plannedFor?: { _id?: unknown } | null }, goal: { ownerDoesWork?: unknown } | null | undefined): boolean {
	return task.listStatus === 'holding' && !task.plannedFor?._id && goal?.ownerDoesWork !== true;
}

// ---------------------------------------------------------------------------
// Order
// ---------------------------------------------------------------------------

/** Final order for a reorder request: the ids asked for (known ones, once each), then the rest as they were. */
export function mergeOrder(current: readonly string[], requested: readonly unknown[]): string[] {
	const known = new Set(current);
	const out: string[] = [];
	const seen = new Set<string>();
	for (const id of requested) {
		if (typeof id === 'string' && known.has(id) && !seen.has(id)) {
			out.push(id);
			seen.add(id);
		}
	}
	for (const id of current) if (!seen.has(id)) out.push(id);
	return out;
}

/** PRD 22 R10: ranks 1..n for a horizon; only the rows whose rank changes are returned. */
export function rerank(current: readonly { id: string; rank: number }[], orderedIds: readonly unknown[]): { id: string; rank: number }[] {
	const before = [...current].sort((a, b) => a.rank - b.rank || (a.id < b.id ? -1 : 1));
	const was = new Map(before.map((g) => [g.id, g.rank]));
	return mergeOrder(
		before.map((g) => g.id),
		orderedIds
	)
		.map((id, i) => ({ id, rank: i + 1 }))
		.filter((g) => was.get(g.id) !== g.rank);
}

const ON_LIST_ORDER: Record<string, number> = { doing: 0, on_list: 1, waiting: 2 };
export const GOAL_DONE_CAP = 50;

/**
 * PRD 22 R7: on lists first (doing, on_list, waiting), then queued by
 * goalOrder, then done, newest first, at most 50. Dropped tasks are left out.
 */
export function orderGoalTasks<T extends { listStatus: string; goalOrder: number; closedAt?: number; id: string }>(tasks: readonly T[]): T[] {
	const onLists = tasks.filter((t) => t.listStatus in ON_LIST_ORDER).sort((a, b) => ON_LIST_ORDER[a.listStatus] - ON_LIST_ORDER[b.listStatus] || a.goalOrder - b.goalOrder || (a.id < b.id ? -1 : 1));
	const queued = tasks.filter((t) => t.listStatus === 'holding').sort((a, b) => a.goalOrder - b.goalOrder || (a.id < b.id ? -1 : 1));
	const done = tasks
		.filter((t) => t.listStatus === 'done')
		.sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0))
		.slice(0, GOAL_DONE_CAP);
	return [...onLists, ...queued, ...done];
}

// ---------------------------------------------------------------------------
// Permissions (PRD 22 D3, D9, R11, R12)
// ---------------------------------------------------------------------------

export const GOAL_ACTIONS = ['read', 'create', 'update', 'rank', 'close', 'check', 'caps', 'now_plan', 'attach', 'detach', 'reorder_tasks', 'planned_for'] as const;
export type GoalAction = (typeof GOAL_ACTIONS)[number];
const OWNER_ACTIONS: readonly GoalAction[] = ['attach', 'detach', 'reorder_tasks', 'planned_for'];

/**
 * Who may do what. `machine` = a key caller or the system actor: it may read
 * and nothing else. Management does everything. The goal's owner may attach,
 * detach, reorder and plan its tasks. Everyone else reads.
 */
export function canGoal(action: GoalAction, who: { manager?: boolean; goalOwner?: boolean; machine?: boolean }): boolean {
	if (action === 'read') return true;
	if (who.machine) return false;
	if (who.manager) return true;
	return !!who.goalOwner && OWNER_ACTIONS.includes(action);
}

/**
 * PRD 22 R12: may this person put their own new task under the goal? Yes for
 * management and the goal's owner; otherwise only a task for themselves, under
 * a goal they already have tasks under.
 */
export function canAttachOwnTask(who: { manager?: boolean; goalOwner?: boolean; hasTasksUnder?: boolean; taskIsOwn?: boolean }): boolean {
	if (who.manager || who.goalOwner) return true;
	return !!who.taskIsOwn && !!who.hasTasksUnder;
}

// ---------------------------------------------------------------------------
// Plans (PRD 22 R14)
// ---------------------------------------------------------------------------

export type PlanHistoryRow = { planId: string; from: Date | null; to: Date };

/**
 * Attaching a plan. The plan it replaces goes to planHistory with the time it
 * was in use. Attaching the same plan again changes nothing (null).
 */
export function planChange(
	goal: { planId?: string | null; planSince?: Date | string | null; createdAt?: Date | string | null },
	nextPlanId: string | null,
	now: Date
): { planId: string | null; planSince: Date | null; push: PlanHistoryRow | null } | null {
	const current = goal.planId || null;
	if ((nextPlanId || null) === current) return null;
	const since = goal.planSince ?? goal.createdAt ?? null;
	return {
		planId: nextPlanId || null,
		planSince: nextPlanId ? now : null,
		push: current ? { planId: current, from: since ? new Date(since) : null, to: now } : null
	};
}

// ---------------------------------------------------------------------------
// Closing (PRD 22 R13)
// ---------------------------------------------------------------------------

export type CloseEffect = { taskId: string; effect: 'loose_next' | 'loose_later' };

/**
 * What closing a goal does to its open tasks. Tasks on lists stop the close
 * (TASKS_OPEN) unless forced; forced, they go to holding with no goal as loose
 * Next items. Queued tasks become loose Later items. Closed tasks keep the goal
 * as history.
 */
export function closeEffects(tasks: readonly { id: string; listStatus: string }[], force: boolean): { blocked: string[]; effects: CloseEffect[] } {
	const onLists = tasks.filter((t) => t.listStatus in ON_LIST_ORDER);
	if (onLists.length && !force) return { blocked: onLists.map((t) => t.id), effects: [] };
	return {
		blocked: [],
		effects: [
			...onLists.map((t) => ({ taskId: t.id, effect: 'loose_next' as const })),
			...tasks.filter((t) => t.listStatus === 'holding').map((t) => ({ taskId: t.id, effect: 'loose_later' as const }))
		]
	};
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

const iso = (v: unknown): string | null => {
	const t = ms(v);
	return t ? new Date(t).toISOString() : null;
};
const person = (p: any): GoalPerson | null => (p?._id ? { _id: String(p._id), username: String(p.username ?? '') } : null);
const horizonOf = (v: unknown): Horizon => (isHorizon(v) ? v : 'next');
const statusOf = (v: unknown): GoalStatus => (v === 'closed' || v === 'dropped' ? v : 'open');

export function goalRef(g: any): GoalRef {
	return { id: String(g._id), number: g.number ?? null, title: String(g.title ?? ''), horizon: horizonOf(g.horizon), ...(g.ownerDoesWork === true ? { ownerDoesWork: true } : {}) };
}

export function toGoalView(
	g: any,
	counts: GoalCounts,
	extra: { plan?: GoalView['plan']; lastTaskClosedAt?: Date | string | null; now?: Date; laterFlagDays?: number; unassigned?: number } = {}
): GoalView {
	const status = statusOf(g.status);
	const horizon = horizonOf(g.horizon);
	const checks: GoalCheck[] = (Array.isArray(g.checks) ? g.checks : []).map((c: any) => ({
		at: iso(c?.at) ?? new Date(0).toISOString(),
		by: String(c?.by ?? ''),
		outcome: c?.outcome as GoalCheckOutcome,
		note: c?.note ?? null
	}));
	return {
		id: String(g._id),
		number: g.number ?? null,
		title: String(g.title ?? ''),
		output: typeof g.output === 'string' && g.output.trim() ? g.output : null,
		owner: person(g.owner),
		horizon,
		rank: typeof g.rank === 'number' ? g.rank : 0,
		status,
		plan: extra.plan ?? null,
		cycle: typeof g.cycle === 'number' && g.cycle >= 1 ? g.cycle : 1,
		counts,
		needsCheck: goalNeedsCheck({ status, horizon, checks }, counts, extra.lastTaskClosedAt ?? null),
		flagged: isFlagged({ horizon, open: status === 'open', updatedAt: g.updatedAt, laterReviewedAt: g.laterReviewedAt }, extra.now ?? new Date(), extra.laterFlagDays ?? 60),
		checks,
		createdAt: iso(g.createdAt) ?? new Date(0).toISOString(),
		updatedAt: iso(g.updatedAt) ?? iso(g.createdAt) ?? new Date(0).toISOString(),
		closedAt: iso(g.closedAt),
		closeNote: g.closeNote ?? null,
		ownerDoesWork: g.ownerDoesWork === true,
		unassigned: g.ownerDoesWork === true || status !== 'open' ? 0 : Math.max(0, extra.unassigned ?? 0)
	};
}

export function toGoalTask(t: any, listStatus: string, needs: string[]): GoalTask {
	return {
		id: String(t._id),
		trackingNumber: t.trackingNumber ?? null,
		title: String(t.title ?? ''),
		listStatus,
		assignee: person(t.assignee),
		plannedFor: person(t.plannedFor),
		goalOrder: typeof t.goalOrder === 'number' ? t.goalOrder : 0,
		workMode: t.workMode === 'agent' || t.workMode === 'hands_on' ? t.workMode : 'either',
		estimateDays: typeof t.estimateDays === 'number' && t.estimateDays > 0 ? t.estimateDays : null,
		needs
	};
}

const HORIZON_ORDER: Record<Horizon, number> = { now: 0, next: 1, later: 2 };
/** Horizon (now, next, later), then rank, then number. */
export function compareGoals(a: Pick<GoalView, 'horizon' | 'rank' | 'number' | 'id'>, b: Pick<GoalView, 'horizon' | 'rank' | 'number' | 'id'>): number {
	return HORIZON_ORDER[a.horizon] - HORIZON_ORDER[b.horizon] || a.rank - b.rank || String(a.number ?? a.id).localeCompare(String(b.number ?? b.id));
}

// ---------------------------------------------------------------------------
// Amendment 1 (PRD 22 R20, R21; PRD 23 R19, R20)
// ---------------------------------------------------------------------------

/** PRD 22 R20: has this goal been in Now? `everNow` is stamped from the amendment on; a goal that is in Now counts too. */
export function hasBeenNow(goal: { everNow?: unknown; horizon?: unknown }): boolean {
	return goal?.everNow === true || goal?.horizon === 'now';
}

export type GoalPosition = 'front' | 'end';
/**
 * PRD 22 R21: goalOrder values for `count` tasks joining a goal. `end` follows
 * the last task; `front` goes before every task still waiting or open, in the
 * order given (the first one named is pulled first).
 */
export function ordersFor(position: GoalPosition, openOrders: readonly number[], allOrders: readonly number[], count: number): number[] {
	if (position === 'front') {
		const first = openOrders.length ? Math.min(...openOrders) : allOrders.length ? Math.max(...allOrders) + count + 1 : count + 1;
		return Array.from({ length: count }, (_, i) => first - count + i);
	}
	const last = allOrders.length ? Math.max(...allOrders) : 0;
	return Array.from({ length: count }, (_, i) => last + 1 + i);
}

/** PRD 23 R19: the size the plan counts for a task. No estimate = one day. */
export function planDays(estimateDays: unknown): number {
	return typeof estimateDays === 'number' && Number.isFinite(estimateDays) && estimateDays > 0 ? estimateDays : 1;
}

const WORK_START_H = 8;
const WORK_END_H = 17;
export const WORK_DAY_HOURS = 8;
const HOUR = 3600000;

/** Offset (ms) to add to a UTC instant to read it as wall-clock time in `timeZone`. */
function zoneOffset(at: number, timeZone: string): number {
	const parts = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(new Date(at));
	const n = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
	return Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute'), n('second')) - Math.floor(at / 1000) * 1000;
}

/** The stretches a task spent in doing, from its transitions (legacy status `wip`). An open stretch ends at `until`. */
export function doingIntervals(transitions: readonly { toStatus?: unknown; timestamp?: unknown }[] | null | undefined, until: Date): [number, number][] {
	const rows = [...(transitions ?? [])].map((t) => ({ to: String(t?.toStatus ?? ''), at: ms(t?.timestamp) })).filter((t) => t.at).sort((a, b) => a.at - b.at);
	const out: [number, number][] = [];
	let start: number | null = null;
	for (const t of rows) {
		if (t.to === 'wip') start ??= t.at;
		else if (start !== null) {
			if (t.at > start) out.push([start, t.at]);
			start = null;
		}
	}
	if (start !== null && until.getTime() > start) out.push([start, until.getTime()]);
	return out;
}

/**
 * PRD 23 R20: working days in the given stretches. Working time is 08:00–17:00
 * lab time, Monday to Friday, at most eight hours a day; the result is in
 * quarter-day steps with a minimum of 0.25. No time in doing at all → null:
 * nothing was measured, so nothing is invented.
 */
export function actualDaysOf(intervals: readonly [number, number][], timeZone = 'America/Chicago'): number | null {
	if (!intervals.length) return null;
	const perDay = new Map<number, number>();
	for (const [from, to] of intervals) {
		if (!(to > from)) continue;
		const a = from + zoneOffset(from, timeZone);
		const b = to + zoneOffset(to, timeZone);
		for (let day = Math.floor(a / (24 * HOUR)); day * 24 * HOUR < b; day++) {
			const dow = new Date(day * 24 * HOUR).getUTCDay();
			if (dow === 0 || dow === 6) continue;
			const open = day * 24 * HOUR + WORK_START_H * HOUR;
			const close = day * 24 * HOUR + WORK_END_H * HOUR;
			const worked = Math.min(b, close) - Math.max(a, open);
			if (worked > 0) perDay.set(day, (perDay.get(day) ?? 0) + worked);
		}
	}
	let days = 0;
	for (const worked of perDay.values()) days += Math.min(worked / HOUR, WORK_DAY_HOURS) / WORK_DAY_HOURS;
	return Math.max(0.25, Math.round(days * 4) / 4);
}

export const SIZE_ACCURACY_SAMPLE = 30;
export type SizeAccuracy = { ratio: number | null; count: number };
/**
 * PRD 23 R20: the median of actual over estimate for the last 30 finished tasks
 * that had both, and how many there were. Above 1 = tasks run longer than estimated.
 */
export function sizeAccuracyOf(tasks: readonly { estimateDays?: unknown; actualDays?: unknown; doneAt?: unknown }[]): SizeAccuracy {
	const pos = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
	const ratios = tasks
		.filter((t) => pos(t.estimateDays) && pos(t.actualDays))
		.sort((a, b) => ms(b.doneAt) - ms(a.doneAt))
		.slice(0, SIZE_ACCURACY_SAMPLE)
		.map((t) => (t.actualDays as number) / (t.estimateDays as number))
		.sort((a, b) => a - b);
	if (!ratios.length) return { ratio: null, count: 0 };
	const mid = Math.floor(ratios.length / 2);
	const median = ratios.length % 2 ? ratios[mid] : (ratios[mid - 1] + ratios[mid]) / 2;
	return { ratio: Math.round(median * 100) / 100, count: ratios.length };
}

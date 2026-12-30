/** Browser-side calls to the goals API (hub PRD 22 §4, PRD 23 R6d–R6e) and the small rules the goal screens share. */
import type { GoalCheckOutcome, GoalRef, GoalTask, GoalView, Horizon, NowPlan, NowPull } from '$lib/shared/goals';
import { listApi, type ApiResult, type ListItem, type Person } from './list-client';

export type GoalCaps = { now: number; activeGoals: number; laterFlagDays: number; /** Advice on how many open goals Now plus Next should hold (PRD 22 R22). */ goalCountAdvice?: number };
export const DEFAULT_GOAL_COUNT_ADVICE = 10;
/** Where a task lands in a goal's queue (PRD 22 R21). */
export type QueuePosition = 'front' | 'end';
/** One person's load against the soft caps (PRD 23 R2, R3). */
export type PersonLoad = { user: Person; now: number; /** Now goals with a task of theirs on their list (PRD 23 R22). */ goals: number; /** Open goals they own. */ owns?: number };
export type LooseCounts = { next: number; later: number; flagged: number };
/** A queued task the night plan left where it was, and why (PRD 23 R6). */
export type NowSkip = { taskId: string; reason: string; trackingNumber?: string | null; title?: string; goalId?: string | null };
export type NowPlanView = NowPlan & { skipped?: NowSkip[] };
/** What the plan lines show for a task id. */
export type TaskLabel = { trackingNumber: string | null; title: string };

const goalPath = (id: string, rest = '') => `/api/list/goals/${encodeURIComponent(id)}${rest}`;

/** GET with the list API's error shape. */
export async function listGet<T = unknown>(path: string): Promise<ApiResult<T>> {
	try {
		const res = await fetch(path, { headers: { accept: 'application/json' } });
		const data = await res.json().catch(() => ({}));
		if (!res.ok) return { ok: false, error: data?.error ?? data?.message ?? `Request failed (${res.status}).` };
		return { ok: true, data: data as T };
	} catch {
		return { ok: false, error: 'Could not reach the server.' };
	}
}

/** What the goal form hands back (New Goal and Edit). */
export type GoalFormValues = { title: string; output: string; ownerId: string; horizon: Horizon; /** Why the output changed (PRD 22 R20); empty when not asked for. */ reason: string };
/** What a save handler tells the form: null when saved, else the message and the server's code. */
export type GoalFormProblem = { error: string; code?: string } | null;
export const OUTPUT_REASON_REQUIRED = 'OUTPUT_REASON_REQUIRED';
export type GoalInput = { title?: string; output?: string; ownerId?: string; horizon?: Horizon; planId?: string | null; laterReviewed?: true; /** The owner also does the tasks (PRD 23 R21). */ ownerDoesWork?: boolean; /** With a changed output on a goal that has been in Now (PRD 22 R20). */ outputReason?: string };
export const createGoal = (body: GoalInput) => listApi<{ goal: GoalView }>('/api/list/goals', 'POST', body);
export const patchGoal = (id: string, body: GoalInput) => listApi<{ goal: GoalView }>(goalPath(id), 'PATCH', body);
export const reorderGoals = (horizon: Horizon, orderedIds: string[]) => listApi<{ goals: GoalView[] }>('/api/list/goals/reorder', 'POST', { horizon, orderedIds });
export const attachTasks = (id: string, taskIds: string[], position: QueuePosition = 'end') =>
	listApi<{ goal: GoalView; tasks: GoalTask[] }>(goalPath(id, '/tasks'), 'POST', { taskIds, ...(position === 'front' ? { position } : {}) });
export const detachTask = (id: string, taskId: string) => listApi<{ goal: GoalView; tasks: GoalTask[] }>(goalPath(id, `/tasks/${encodeURIComponent(taskId)}`), 'DELETE');
export const reorderGoalTasks = (id: string, orderedTaskIds: string[]) => listApi<{ tasks: GoalTask[] }>(goalPath(id, '/tasks/reorder'), 'POST', { orderedTaskIds });
/** "Planned For" on several tasks of a goal at once; null clears it (PRD 23 R24). */
export const setPlannedForMany = (id: string, taskIds: string[], userId: string | null) =>
	listApi<{ goal: GoalView; tasks: GoalTask[] }>(goalPath(id, '/tasks/planned-for'), 'POST', { taskIds, userId });
/** PRD 23 R21, R24: a queued task nobody is named for, under a goal whose owner does not do the work. */
export const needsPerson = (t: Pick<GoalTask, 'listStatus' | 'plannedFor'>, goal: Pick<GoalView, 'ownerDoesWork'>) => t.listStatus === 'holding' && !t.plannedFor && !goal.ownerDoesWork;
export const NEEDS_PERSON_STYLE = 'background: rgba(245, 158, 11, 0.2); color: #f59e0b;';
export const closeGoal = (id: string, body: { outcome: 'met' | 'dropped'; note: string; force?: boolean }) => listApi<{ goal: GoalView }>(goalPath(id, '/close'), 'POST', body);
export const checkGoal = (id: string, body: { outcome: Exclude<GoalCheckOutcome, 'met'>; note: string }) => listApi<{ goal: GoalView }>(goalPath(id, '/check'), 'POST', body);
export const getNowPlan = () => listGet<{ plan: NowPlanView }>('/api/list/goals/now-plan');
export const applyNowPlan = () => listApi<{ plan: NowPlanView; applied: NowPull[]; failed: { taskId: string; error: string }[] }>('/api/list/goals/now-plan/apply', 'POST', {});
export const saveGoalCaps = (caps: Partial<GoalCaps>) => listApi<{ caps: GoalCaps }>('/api/list/goals/caps', 'PATCH', caps);
/** Number and title of the tasks a plan names: from their goals' task lists, or the item itself for a task with no goal. */
export async function labelsFor(pulls: readonly Pick<NowPull, 'taskId' | 'goalId'>[]): Promise<Record<string, TaskLabel>> {
	const out: Record<string, TaskLabel> = {};
	const goalIds = [...new Set(pulls.map((p) => p.goalId).filter((g): g is string => !!g))];
	const loose = pulls.filter((p) => !p.goalId).map((p) => p.taskId);
	await Promise.all([
		...goalIds.map(async (g) => {
			const res = await listGet<{ tasks: GoalTask[] }>(goalPath(g));
			if (res.ok) for (const t of res.data.tasks ?? []) out[t.id] = { trackingNumber: t.trackingNumber, title: t.title };
		}),
		...loose.map(async (id) => {
			const res = await listGet<{ item: ListItem }>(`/api/list/items/${encodeURIComponent(id)}`);
			if (res.ok && res.data.item) out[id] = { trackingNumber: res.data.item.trackingNumber, title: res.data.item.title };
		})
	]);
	return out;
}
/** Goal, planned person and distance of one task go through the item route (PRD 22 §4). */
export const setItemGoalFields = (taskId: string, body: { goalId?: string | null; plannedFor?: string | null; horizon?: 'next' | 'later'; laterReviewed?: true }) =>
	listApi<{ item: ListItem }>(`/api/list/items/${encodeURIComponent(taskId)}`, 'PATCH', body);

/** Words in a goal title; the screens advise 3 to 9 (PRD 22 R8). */
export function wordCount(title: string): number {
	return title.trim().split(/\s+/).filter(Boolean).length;
}
export const wordsAdvised = (n: number) => n >= 3 && n <= 9;

/** "GOAL-004 Build Wax Filling System", or the title alone for a goal with no number. */
export const goalLabel = (g: Pick<GoalRef, 'number' | 'title'>) => (g.number ? `${g.number} ${g.title}` : g.title);

/** The ids with `id` moved one place up (-1) or down (1); null when it cannot move. */
export function movedIds(ids: readonly string[], id: string, dir: -1 | 1): string[] | null {
	const i = ids.indexOf(id);
	const j = i + dir;
	if (i < 0 || j < 0 || j >= ids.length) return null;
	const next = [...ids];
	[next[i], next[j]] = [next[j], next[i]];
	return next;
}

export type GoalGroup<T> = { key: string; goal: GoalRef | null; label: string; items: T[] };
type Groupable = { goal?: GoalRef | null; routine?: unknown | null };
export const ROUTINE_GROUP = 'routine';
export const NO_GOAL_GROUP = 'none';
/** Which group a list row belongs to: its goal, else Routine for routine work, else No Goal. */
export const groupKeyOf = (item: Groupable) => (item.goal ? `goal:${item.goal.id}` : item.routine ? ROUTINE_GROUP : NO_GOAL_GROUP);

/**
 * A person's open rows under one heading per goal, in goal rank order, then
 * Routine, then No Goal (PRD 24 R20). Rows keep their order inside a group.
 * `goalOrder` is the open goals' ids by distance then rank; a goal missing
 * from it (closed since, or not loaded) comes after the ranked ones.
 */
export function groupByGoal<T extends Groupable>(items: readonly T[], goalOrder: readonly string[] = []): GoalGroup<T>[] {
	const groups = new Map<string, GoalGroup<T>>();
	for (const item of items) {
		const key = groupKeyOf(item);
		const g = groups.get(key) ?? { key, goal: item.goal ?? null, label: item.goal ? goalLabel(item.goal) : key === ROUTINE_GROUP ? 'Routine' : 'No Goal', items: [] };
		g.items.push(item);
		groups.set(key, g);
	}
	const place = (g: GoalGroup<T>) => {
		if (!g.goal) return g.key === ROUTINE_GROUP ? goalOrder.length + 1 : goalOrder.length + 2;
		const at = goalOrder.indexOf(g.goal.id);
		return at < 0 ? goalOrder.length : at;
	};
	return [...groups.values()].map((g, i) => ({ g, i })).sort((a, b) => place(a.g) - place(b.g) || a.i - b.i).map((x) => x.g);
}

/** The goals a row list touches, once each, in first-seen order. */
export function goalsOf(items: readonly Groupable[]): GoalRef[] {
	const seen = new Map<string, GoalRef>();
	for (const i of items) if (i.goal && !seen.has(i.goal.id)) seen.set(i.goal.id, i.goal);
	return [...seen.values()];
}

/** "Sam" for a planned person, from the people list when it has a display name. */
export function nameOf(p: { _id: string; username: string } | null | undefined, people: readonly Person[] = []): string {
	if (!p) return '';
	const full = people.find((x) => x._id === p._id);
	return full?.displayName || p.username;
}

/** Over the soft cap: shown in the warning colour, never enforced (PRD 23 D9). */
export const overCap = (n: number, cap: number) => n > cap;
export const WARN_STYLE = 'color: #f59e0b;';

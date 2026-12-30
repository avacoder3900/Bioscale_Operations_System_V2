/**
 * The one door from the nightly synthesis and the team brief to the goals
 * service (hub PRD 22, 23). Everything they need from goals is asked for here,
 * so the two packages meet in one file.
 *
 * Reads are soft: when goals cannot be read the night still writes its draft
 * and a session still gets its brief, with no goal data. Writes are not soft:
 * a failure is the proposal's `applyError`.
 */
import type { Actor } from '$lib/server/list/logic';
import { isHorizon, type GoalTask, type GoalView, type Horizon, type NowRoom, type NowUnassigned } from '$lib/shared/goals';
import { attachTasks as attach, getGoal, listGoals, reorderGoals, reorderGoalTasks as reorder, setPlannedFor as planFor, updateGoal } from '$lib/server/goals/service';
import { buildNowPlan, loadNowPlanInputs } from '$lib/server/goals/now-plan';
import { goalCaps } from '$lib/server/hub/settings';
import * as goalsService from '$lib/server/goals/service';
import { DEFAULT_CAPS, type Caps, type GoalInput, type NightPlan, type SizeAccuracy } from './gather.js';

/** Every open goal, by distance then rank. */
export async function openGoals(): Promise<GoalView[]> {
	return listGoals({ status: 'open' });
}

/** One goal with its tasks, or null when it is gone. */
export async function goalWithTasks(goalId: string): Promise<{ goal: GoalView; tasks: GoalTask[] } | null> {
	try {
		return await getGoal(goalId);
	} catch (e) {
		if ((e as any)?.code === 'NOT_FOUND') return null;
		throw e;
	}
}

export type NightGoals = { goals: GoalInput[]; nowPlan: NightPlan | null; caps: Caps; error: string | null };

/**
 * PRD 25 R1, R2, R4: the open goals in Now and Next with their tasks, the plan
 * for `planDay`, and the caps. Never throws: on a failure the night runs with
 * no goals and `error` says why.
 */
export async function nightGoals(planDay: string): Promise<NightGoals> {
	try {
		const caps = await goalCaps();
		const open = (await openGoals()).filter((g) => g.horizon === 'now' || g.horizon === 'next');
		const goals: GoalInput[] = [];
		for (const g of open) {
			const one = await goalWithTasks(g.id);
			if (one) goals.push(one);
		}
		const nowPlan = buildNowPlan(await loadNowPlanInputs(), caps, planDay);
		return { goals, nowPlan, caps, error: null };
	} catch (e) {
		console.error('[SYNTHESIS] goals unavailable', (e as Error)?.message);
		return { goals: [], nowPlan: null, caps: { ...DEFAULT_CAPS }, error: ((e as Error)?.message || 'Goals could not be read.').slice(0, 300) };
	}
}

/**
 * PRD 23 R20 through the door: how one person's estimates (or, with no id, the
 * team's) have held up. Soft: `{ ratio: null, count: 0 }` when the goals service
 * has no `sizeAccuracy` or it fails, so the night and the review page carry on.
 */
export async function sizeAccuracy(userId?: string | null): Promise<SizeAccuracy> {
	try {
		const fn = (goalsService as Record<string, unknown>).sizeAccuracy as ((userId?: string | null) => Promise<SizeAccuracy>) | undefined;
		if (typeof fn !== 'function') return { ratio: null, count: 0 };
		const a = await fn(userId ?? null);
		return { ratio: typeof a?.ratio === 'number' ? a.ratio : null, count: typeof a?.count === 'number' ? a.count : 0 };
	} catch (e) {
		console.error('[SYNTHESIS] size accuracy unavailable', (e as Error)?.message);
		return { ratio: null, count: 0 };
	}
}

/** The three settings (PRD 23 R1). */
export async function caps(): Promise<Caps> {
	return goalCaps();
}

export async function attachTasks(goalId: string, taskIds: string[], actor: Actor): Promise<void> {
	await attach(goalId, taskIds, actor);
}

export async function setPlannedFor(taskId: string, userId: string | null, actor: Actor): Promise<void> {
	await planFor(taskId, userId, actor);
}

export async function reorderGoalTasks(goalId: string, orderedTaskIds: string[], actor: Actor): Promise<void> {
	await reorder(goalId, orderedTaskIds, actor);
}

/**
 * Hub PRD 30 R1: what the morning review shows beside the draft, read from the
 * Now plan for `day` (PRD 23 R21, R23): the queued tasks that need a person
 * and who has room. Soft: empty when goals cannot be read.
 */
export async function reviewPlan(day: string): Promise<{ unassigned: NowUnassigned[]; room: NowRoom[]; cap: number; error: string | null }> {
	try {
		const caps = await goalCaps();
		const plan = buildNowPlan(await loadNowPlanInputs(), caps, day);
		return { unassigned: plan.unassigned ?? [], room: plan.room ?? [], cap: caps.now, error: null };
	} catch (e) {
		console.error('[SYNTHESIS] plan for the review unavailable', (e as Error)?.message);
		return { unassigned: [], room: [], cap: DEFAULT_CAPS.now, error: ((e as Error)?.message || 'Goals could not be read.').slice(0, 300) };
	}
}

/**
 * Hub PRD 30 `goal_move`: a goal to another distance, to a rank inside its
 * distance (1 is first), or both. No task moves (PRD 23 R12). The goals
 * service decides whether the actor may.
 */
export async function moveGoal(goalId: string, to: { horizon?: Horizon; rank?: number }, actor: Actor): Promise<void> {
	let goal = (await getGoal(goalId)).goal;
	if (to.horizon && isHorizon(to.horizon) && to.horizon !== goal.horizon) goal = await updateGoal(goalId, { horizon: to.horizon }, actor);
	if (to.rank && to.rank >= 1) {
		const ids = (await listGoals({ status: 'open', horizon: goal.horizon })).map((g) => g.id).filter((id) => id !== goalId);
		ids.splice(Math.min(Math.round(to.rank) - 1, ids.length), 0, goalId);
		await reorderGoals(goal.horizon, ids, actor);
	}
}

/** Hub PRD 30 `goal_owner`. */
export async function setGoalOwner(goalId: string, userId: string, actor: Actor): Promise<void> {
	await updateGoal(goalId, { ownerId: userId }, actor);
}

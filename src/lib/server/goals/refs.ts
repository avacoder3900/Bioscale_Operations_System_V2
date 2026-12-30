/**
 * Goal references for list loads (hub PRD 22 R16). Kept apart from service.ts so
 * the list service can read goal references without importing the goals service
 * (which itself uses the list service).
 */
import { connectDB, Goal, KanbanTask } from '$lib/server/db';
import type { GoalRef } from '$lib/shared/goals';
import { goalRef } from './logic.js';

/** goalId → GoalRef, one query. Unknown ids are simply absent. */
export async function goalRefsByGoalIds(goalIds: readonly (string | null | undefined)[]): Promise<Map<string, GoalRef>> {
	const ids = [...new Set(goalIds.filter((x): x is string => typeof x === 'string' && !!x))];
	const out = new Map<string, GoalRef>();
	if (!ids.length) return out;
	await connectDB();
	const goals = (await Goal.find({ _id: { $in: ids } }).select('number title horizon ownerDoesWork').lean()) as any[];
	for (const g of goals) out.set(String(g._id), goalRef(g));
	return out;
}

/** taskId → the GoalRef of the goal it sits under. Tasks with no goal are absent. */
export async function goalRefsFor(taskIds: readonly string[]): Promise<Map<string, GoalRef>> {
	const ids = [...new Set((Array.isArray(taskIds) ? taskIds : []).filter((x) => typeof x === 'string' && x))];
	const out = new Map<string, GoalRef>();
	if (!ids.length) return out;
	await connectDB();
	const tasks = (await KanbanTask.find({ _id: { $in: ids }, goalId: { $exists: true, $ne: null } }).select('goalId').lean()) as any[];
	const refs = await goalRefsByGoalIds(tasks.map((t) => t.goalId));
	for (const t of tasks) {
		const ref = refs.get(String(t.goalId));
		if (ref) out.set(String(t._id), ref);
	}
	return out;
}

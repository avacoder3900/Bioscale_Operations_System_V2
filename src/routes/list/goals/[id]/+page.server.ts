/** One goal (hub PRD 24 §4): the goal, its tasks in the service's order, its earlier plans, and what the viewer may change. */
import { error, redirect } from '@sveltejs/kit';
import { requirePermission, hasPermission, isAdmin } from '$lib/server/permissions';
import { connectDB, PlanningDocument } from '$lib/server/db';
import { isListManager } from '$lib/server/list/http';
import { listPeople } from '$lib/server/list/service';
import { GoalError, getGoal, goalOutputHistory, goalPlanHistory } from '$lib/server/goals/service';
import { loadAllHolding, splitHolding } from '../../loose-work.server';
import { GOAL_CHECK_OUTCOMES } from '$lib/shared/goals';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, params, url }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'kanban:read');
	const found = await getGoal(params.id).catch((e) => {
		if (e instanceof GoalError && e.code === 'NOT_FOUND') return null;
		throw e;
	});
	if (!found) error(404, 'Goal not found.');
	const meId = String(locals.user._id);
	const isManager = isListManager(locals.user);
	const canWrite = hasPermission(locals.user, 'kanban:write') || isAdmin(locals.user);
	// PRD 22 R11: management, or the goal's owner, orders and fills the goal's queue.
	const canEdit = canWrite && (isManager || found.goal.owner?._id === meId);
	const open = found.goal.status === 'open';
	await connectDB();
	const [history, outputHistory, people, plans, holding] = await Promise.all([
		goalPlanHistory(found.goal.id),
		// PRD 22 R20: "Output Changed" entries for History.
		goalOutputHistory(found.goal.id),
		listPeople(),
		// "Use This Plan": finalized plans, newest first. Management only.
		isManager && open ? (PlanningDocument.find({ status: 'active' }).select('_id title version').sort({ createdAt: -1 }).limit(100).lean() as Promise<any[]>) : [],
		// "Attach Existing": loose tasks to search by number or text.
		canEdit && open ? loadAllHolding() : []
	]);
	const loose = splitHolding(holding);
	return JSON.parse(
		JSON.stringify({
			goal: found.goal,
			tasks: found.tasks,
			outputHistory,
			earlierPlans: history.map(({ planId, ...p }) => ({ id: planId, ...p })),
			plans: plans.map((p) => ({ id: String(p._id), title: p.title ?? 'Plan', version: p.version ?? null })),
			loose: [...loose.next, ...loose.later].map((i) => ({ id: i.id, trackingNumber: i.trackingNumber, title: i.title })),
			people,
			isManager,
			// `?check=1&outcome=…` (the morning review's link): the check panel open with that choice. Management only.
			check:
				isManager && open && url.searchParams.get('check') === '1'
					? { outcome: ((o) => ((GOAL_CHECK_OUTCOMES as readonly string[]).includes(o ?? '') ? o : null))(url.searchParams.get('outcome')) }
					: null,
			canEdit,
			me: { id: meId, username: locals.user.username }
		})
	);
};

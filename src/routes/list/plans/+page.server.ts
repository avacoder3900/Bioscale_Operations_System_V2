/** Plans: drafts waiting for a person and filed planning documents, newest first, with how many of the items each one created are done. */
import { redirect } from '@sveltejs/kit';
import { requirePermission, hasPermission, isAdmin } from '$lib/server/permissions';
import { ageDays } from '$lib/server/plans/logic';
import { connectDB, PlanningDocument, KanbanTask } from '$lib/server/db';
import { deriveListStatus } from '$lib/shared/list-status';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'kanban:read');
	await connectDB();

	const plans = (await PlanningDocument.find({})
		.select('_id title version status supersedes authoredBy filedVia context createdAt sourceMemoId reviewer steps.title finalizedAt')
		.sort({ createdAt: -1 })
		.lean()) as any[];
	const items = plans.length
		? ((await KanbanTask.find({ sourceRef: { $in: plans.map((p) => `plan:${p._id}`) } })
				.select('sourceRef status listStatus assignee')
				.lean()) as any[])
		: [];
	const counts = new Map<string, { total: number; done: number }>();
	for (const t of items) {
		const c = counts.get(t.sourceRef) ?? { total: 0, done: 0 };
		c.total += 1;
		if (deriveListStatus(t) === 'done') c.done += 1;
		counts.set(t.sourceRef, c);
	}
	return {
		plans: JSON.parse(
			JSON.stringify(
				plans.map(({ steps, ...p }) => ({
					...p,
					// Hub PRD 14 C: a draft shows who reviews it and how long it has waited.
					stepCount: Array.isArray(steps) ? steps.length : 0,
					reviewerName: p.reviewer?.username ?? null,
					waitingDays: p.status === 'draft' ? ageDays(p.createdAt) : 0,
					itemsTotal: counts.get(`plan:${p._id}`)?.total ?? 0,
					itemsDone: counts.get(`plan:${p._id}`)?.done ?? 0
				}))
			)
		),
		canWrite: hasPermission(locals.user, 'kanban:write') || isAdmin(locals.user)
	};
};

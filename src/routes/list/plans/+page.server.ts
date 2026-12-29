/** Plans: filed planning documents, newest first, with how many of the items each one created are done. */
import { redirect } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { connectDB, PlanningDocument, KanbanTask } from '$lib/server/db';
import { deriveListStatus } from '$lib/shared/list-status';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'kanban:read');
	await connectDB();

	const plans = (await PlanningDocument.find({})
		.select('_id title version status supersedes authoredBy filedVia context createdAt')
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
				plans.map((p) => ({
					...p,
					itemsTotal: counts.get(`plan:${p._id}`)?.total ?? 0,
					itemsDone: counts.get(`plan:${p._id}`)?.done ?? 0
				}))
			)
		)
	};
};

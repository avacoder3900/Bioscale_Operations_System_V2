/** One plan: its text as filed, the items it created with their list status, and what it supersedes. */
import { error, redirect } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { connectDB, PlanningDocument, KanbanTask } from '$lib/server/db';
import { deriveListStatus } from '$lib/shared/list-status';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, params }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'kanban:read');
	await connectDB();

	const plan = (await PlanningDocument.findById(params.planId).lean()) as any;
	if (!plan) error(404, 'Plan not found.');

	const [spawned, predecessor, successor] = await Promise.all([
		KanbanTask.find({ sourceRef: `plan:${plan._id}` })
			.select('_id trackingNumber title status listStatus assignee itemType tags archived')
			.sort({ createdAt: 1 })
			.lean() as Promise<any[]>,
		plan.supersedes ? PlanningDocument.findById(plan.supersedes).select('_id title version').lean() : null,
		PlanningDocument.findOne({ supersedes: plan._id }).select('_id title version').lean()
	]);

	return JSON.parse(
		JSON.stringify({
			plan,
			spawned: spawned.map((t) => ({
				id: String(t._id),
				trackingNumber: t.trackingNumber ?? null,
				title: t.title,
				listStatus: deriveListStatus(t),
				assignee: t.assignee?.username ?? null,
				milestone: t.itemType === 'milestone',
				tags: (t.tags ?? []).slice(0, 3),
				archived: t.archived === true
			})),
			predecessor,
			successor
		})
	);
};

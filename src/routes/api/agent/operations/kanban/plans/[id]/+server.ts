import { json, error } from '@sveltejs/kit';
import { connectDB, PlanningDocument, KanbanTask } from '$lib/server/db';
import { requireAgentApiKey } from '$lib/server/api-auth';
import { deriveListStatus } from '$lib/shared/list-status';
import type { RequestHandler } from './$types';

/** KB2-27 — one plan: the markdown verbatim + a live index of spawned tasks. */
export const GET: RequestHandler = async ({ request, params }) => {
	requireAgentApiKey(request);
	await connectDB();

	const plan = (await PlanningDocument.findById(params.id).lean()) as any;
	if (!plan) throw error(404, 'Plan not found');

	const spawned = (await KanbanTask.find({ sourceRef: `plan:${plan._id}` })
		.select('_id trackingNumber title status listStatus assignee itemType tags dueDate archived')
		.sort({ createdAt: 1 })
		.lean()) as any[];

	const successor = (await PlanningDocument.findOne({ supersedes: plan._id })
		.select('_id title version')
		.lean()) as any;

	return json({
		success: true,
		data: {
			...plan,
			// Hub PRD 05: each spawned item carries its list status.
			spawnedTasks: spawned.map((t) => ({ ...t, listStatus: deriveListStatus(t) })),
			supersededBy: successor ? { id: successor._id, title: successor.title, version: successor.version ?? null } : null
		}
	});
};

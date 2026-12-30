/**
 * GET   /api/list/goals/[id] → { goal, tasks, planHistory, outputHistory }
 * PATCH /api/list/goals/[id] { title?, output?, outputReason?, ownerId?, horizon?, planId?, laterReviewed?, ownerDoesWork? } → { goal }   management; human-only (goal_manage)
 * Once a goal has been in Now, changing `output` needs `outputReason` (400 OUTPUT_REASON_REQUIRED) and is kept in outputHistory (PRD 22 R20).
 * A goal cannot move to Now without an output (OUTPUT_REQUIRED) and an owner (OWNER_REQUIRED). Hub PRD 22 §4, PRD 23 R14.
 */
import { json } from '@sveltejs/kit';
import { requireHuman } from '$lib/server/machine-actor';
import { goalBody, goalReader, goalResponse, goalWriter } from '$lib/server/goals/http';
import { getGoal, goalOutputHistory, goalPlanHistory, updateGoal } from '$lib/server/goals/service';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params, locals }) => {
	const actor = goalReader(locals);
	if (actor instanceof Response) return actor;
	return goalResponse(async () => json({ ...(await getGoal(params.id)), planHistory: await goalPlanHistory(params.id), outputHistory: await goalOutputHistory(params.id) }));
};

export const PATCH: RequestHandler = async ({ params, request, locals }) => {
	const gate = await requireHuman({ request, locals }, 'goal_manage');
	if (!gate.ok) return gate.response;
	const actor = goalWriter(locals);
	if (actor instanceof Response) return actor;
	const body = await goalBody(request);
	if (body instanceof Response) return body;
	return goalResponse(async () => {
		const goal = await updateGoal(
			params.id,
			{
				title: body.title,
				output: body.output,
				outputReason: typeof body.outputReason === 'string' ? body.outputReason : typeof body.reason === 'string' ? body.reason : undefined,
				ownerId: body.ownerId === 'me' ? actor._id : body.ownerId,
				horizon: body.horizon,
				planId: body.planId,
				laterReviewed: body.laterReviewed === true ? true : undefined,
				// PRD 23 R21: an unplanned queued task goes to the owner only when this is true.
				ownerDoesWork: body.ownerDoesWork
			},
			actor
		);
		return json({ goal });
	});
};

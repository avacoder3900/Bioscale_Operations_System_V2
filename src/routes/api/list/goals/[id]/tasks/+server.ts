/** POST /api/list/goals/[id]/tasks { taskIds, position?: 'front' | 'end' } → { goal, tasks }   (front = first in the goal's queue, PRD 22 R21)   management or the goal's owner; human-only (goal_manage). Hub PRD 22 R11. */
import { json } from '@sveltejs/kit';
import { requireHuman } from '$lib/server/machine-actor';
import { goalBody, goalResponse, goalWriter } from '$lib/server/goals/http';
import { attachTasks } from '$lib/server/goals/service';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ params, request, locals }) => {
	const gate = await requireHuman({ request, locals }, 'goal_manage');
	if (!gate.ok) return gate.response;
	const actor = goalWriter(locals);
	if (actor instanceof Response) return actor;
	const body = await goalBody(request);
	if (body instanceof Response) return body;
	return goalResponse(async () => json(await attachTasks(params.id, body.taskIds, actor, { position: body.position })));
};

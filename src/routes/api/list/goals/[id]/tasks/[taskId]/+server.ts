/** DELETE /api/list/goals/[id]/tasks/[taskId] → { goal, tasks }   management or the goal's owner; human-only (goal_manage). Hub PRD 22 R11. */
import { json } from '@sveltejs/kit';
import { requireHuman } from '$lib/server/machine-actor';
import { goalResponse, goalWriter } from '$lib/server/goals/http';
import { detachTask, getGoal, goalRefsFor } from '$lib/server/goals/service';
import type { RequestHandler } from './$types';

export const DELETE: RequestHandler = async ({ params, request, locals }) => {
	const gate = await requireHuman({ request, locals }, 'goal_manage');
	if (!gate.ok) return gate.response;
	const actor = goalWriter(locals);
	if (actor instanceof Response) return actor;
	return goalResponse(async () => {
		// Only a task that sits under this goal is taken out; asking again changes nothing.
		const ref = (await goalRefsFor([params.taskId])).get(params.taskId);
		if (ref?.id === params.id) await detachTask(params.taskId, actor);
		return json(await getGoal(params.id));
	});
};

/**
 * POST /api/list/goals/[id]/tasks/planned-for { taskIds, userId: string | null } → { goal, tasks }
 * "Planned For" on several tasks of the goal at once (hub PRD 23 R24); null clears it.
 * Management or the goal's owner; human-only (goal_manage).
 */
import { json } from '@sveltejs/kit';
import { requireHuman } from '$lib/server/machine-actor';
import { goalBody, goalResponse, goalWriter } from '$lib/server/goals/http';
import { setPlannedForMany } from '$lib/server/goals/service';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ params, request, locals }) => {
	const gate = await requireHuman({ request, locals }, 'goal_manage');
	if (!gate.ok) return gate.response;
	const actor = goalWriter(locals);
	if (actor instanceof Response) return actor;
	const body = await goalBody(request);
	if (body instanceof Response) return body;
	return goalResponse(async () => json(await setPlannedForMany(params.id, body.taskIds, body.userId === 'me' ? actor._id : (body.userId ?? null), actor)));
};

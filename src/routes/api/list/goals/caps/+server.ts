/** PATCH /api/list/goals/caps { now?, activeGoals?, laterFlagDays?, goalCountAdvice? } → { caps }   management; human-only (goal_manage). Hub PRD 23 R1. */
import { json } from '@sveltejs/kit';
import { requireHuman } from '$lib/server/machine-actor';
import { goalBody, goalResponse, goalWriter } from '$lib/server/goals/http';
import { setGoalCaps } from '$lib/server/goals/service';
import type { RequestHandler } from './$types';

export const PATCH: RequestHandler = async ({ request, locals }) => {
	const gate = await requireHuman({ request, locals }, 'goal_manage');
	if (!gate.ok) return gate.response;
	const actor = goalWriter(locals);
	if (actor instanceof Response) return actor;
	const body = await goalBody(request);
	if (body instanceof Response) return body;
	return goalResponse(async () => json({ caps: await setGoalCaps({ now: body.now, activeGoals: body.activeGoals, laterFlagDays: body.laterFlagDays, goalCountAdvice: body.goalCountAdvice }, actor) }));
};

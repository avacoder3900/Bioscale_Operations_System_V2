/**
 * POST /api/list/goals/[id]/close { outcome: 'met' | 'dropped', note, force? } → { goal }   management; human-only (goal_close)
 * 409 TASKS_OPEN (with `tasks`) while tasks are on lists, unless force: true. Hub PRD 22 R13.
 */
import { json } from '@sveltejs/kit';
import { requireHuman } from '$lib/server/machine-actor';
import { goalBody, goalResponse, goalWriter } from '$lib/server/goals/http';
import { closeGoal } from '$lib/server/goals/service';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ params, request, locals }) => {
	const gate = await requireHuman({ request, locals }, 'goal_close');
	if (!gate.ok) return gate.response;
	const actor = goalWriter(locals);
	if (actor instanceof Response) return actor;
	const body = await goalBody(request);
	if (body instanceof Response) return body;
	return goalResponse(async () => json({ goal: await closeGoal(params.id, { outcome: body.outcome, note: body.note, force: body.force === true }, actor) }));
};

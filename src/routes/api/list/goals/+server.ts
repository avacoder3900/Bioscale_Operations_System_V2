/**
 * GET  /api/list/goals?horizon=&status=&owner=&person= → { goals, loose: { next, later, flagged }, caps: { now, activeGoals, laterFlagDays, goalCountAdvice }, people, openCounts: { now, next, later } }
 *      openCounts: every open goal by distance, whatever the filters (PRD 22 R22; warn above caps.goalCountAdvice for now + next).
 *      status: open (default), closed, dropped or all. person=<id|me>: goals that person owns or has tasks under.
 *      people: each active person's Now load, active goals (Now goals they have a task from on their list) and ownedGoals (PRD 23 R22).
 *      Each goal carries ownerDoesWork and unassigned (queued tasks with no planned person, PRD 23 R24).
 * POST /api/list/goals { title, output?, ownerId, horizon?, planId?, ownerDoesWork? } → 201 { goal }   management; human-only (goal_manage)
 * Hub PRD 22 §4.
 */
import { json } from '@sveltejs/kit';
import { requireHuman } from '$lib/server/machine-actor';
import { goalBody, goalReader, goalResponse, goalWriter } from '$lib/server/goals/http';
import { createGoal, goalCaps, listGoals, looseCounts, openGoalCounts, peopleLoad } from '$lib/server/goals/service';
import { GOAL_STATUSES, isHorizon } from '$lib/shared/goals';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ url, locals }) => {
	const actor = goalReader(locals);
	if (actor instanceof Response) return actor;
	const q = url.searchParams;
	const horizon = q.get('horizon');
	const status = q.get('status');
	if (horizon && !isHorizon(horizon)) return json({ error: 'horizon must be now, next or later.', code: 'INVALID_INPUT' }, { status: 400 });
	if (status && status !== 'all' && !(GOAL_STATUSES as readonly string[]).includes(status)) {
		return json({ error: 'status must be open, closed, dropped or all.', code: 'INVALID_INPUT' }, { status: 400 });
	}
	const person = q.get('person');
	return goalResponse(async () => {
		const [goals, loose, caps, people, openCounts] = await Promise.all([
			listGoals({ horizon: horizon as any, status: (status as any) || 'open', ownerId: q.get('owner'), personId: person === 'me' ? actor._id : person }),
			looseCounts(),
			goalCaps(),
			peopleLoad(),
			openGoalCounts()
		]);
		return json({ goals, loose, caps, people, openCounts });
	});
};

export const POST: RequestHandler = async ({ request, locals }) => {
	const gate = await requireHuman({ request, locals }, 'goal_manage');
	if (!gate.ok) return gate.response;
	const actor = goalWriter(locals);
	if (actor instanceof Response) return actor;
	const body = await goalBody(request);
	if (body instanceof Response) return body;
	return goalResponse(async () => {
		const goal = await createGoal(
			{
				title: body.title,
				output: body.output ?? null,
				ownerId: body.ownerId === 'me' ? actor._id : body.ownerId,
				horizon: body.horizon ?? undefined,
				planId: typeof body.planId === 'string' ? body.planId : null,
				ownerDoesWork: body.ownerDoesWork === true
			},
			actor
		);
		return json({ goal }, { status: 201 });
	});
};

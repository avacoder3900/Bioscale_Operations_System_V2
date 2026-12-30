/**
 * POST /api/list/goals/now-plan/apply → { plan, applied, failed }
 * "Fill Now Lists" (hub PRD 23 R6d): builds the plan and applies each pull with assignItem as the manager.
 * A person does this: a key caller is refused (403 HUMAN_ONLY, now_plan_apply). Management only.
 */
import { json } from '@sveltejs/kit';
import { requireHuman } from '$lib/server/machine-actor';
import { goalResponse, goalWriter } from '$lib/server/goals/http';
import { applyNowPlan } from '$lib/server/goals/service';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, locals }) => {
	const gate = await requireHuman({ request, locals }, 'now_plan_apply');
	if (!gate.ok) return gate.response;
	const actor = goalWriter(locals);
	if (actor instanceof Response) return actor;
	return goalResponse(async () => json(await applyNowPlan(actor)));
};

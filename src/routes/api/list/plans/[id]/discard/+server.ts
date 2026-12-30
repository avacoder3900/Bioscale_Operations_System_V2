/**
 * POST /api/list/plans/[id]/discard → { discarded }
 * Hub PRD 14 C3: a draft is thrown away (the audit log keeps what it said) and its review item closes.
 * A person does this: a key caller is refused. A final plan cannot be discarded (409).
 */
import { json } from '@sveltejs/kit';
import { requireHuman } from '$lib/server/machine-actor';
import { listActor } from '$lib/server/list/http';
import { planResponse } from '$lib/server/plans/http';
import { discardPlan } from '$lib/server/plans/service';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, locals, params }) => {
	const gate = await requireHuman({ request, locals }, 'plan_discard');
	if (!gate.ok) return gate.response;
	const actor = listActor(locals, 'kanban:write');
	if (actor instanceof Response) return actor;
	return planResponse(async () => json(await discardPlan(params.id, actor)));
};

/**
 * GET   /api/list/plans/[id] → { plan } (with `gaps`: what "Ask what's missing" lists, for a draft)
 * PATCH /api/list/plans/[id] { title?, context?, goal?, deliverable?, steps? } → { plan }
 * Only a draft can be changed (hub PRD 14 C1); a final plan answers 409.
 */
import { json } from '@sveltejs/kit';
import { listActor, listBody } from '$lib/server/list/http';
import { planResponse } from '$lib/server/plans/http';
import { getPlan, updateDraftPlan } from '$lib/server/plans/service';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals, params }) => {
	const actor = listActor(locals, 'kanban:read');
	if (actor instanceof Response) return actor;
	return planResponse(async () => json({ plan: await getPlan(params.id) }));
};

export const PATCH: RequestHandler = async ({ request, locals, params }) => {
	const actor = listActor(locals, 'kanban:write');
	if (actor instanceof Response) return actor;
	const body = await listBody(request);
	if (body instanceof Response) return body;
	return planResponse(async () => json({ plan: await updateDraftPlan(params.id, body, actor) }));
};

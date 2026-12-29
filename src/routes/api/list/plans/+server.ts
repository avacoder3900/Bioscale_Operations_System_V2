/**
 * POST /api/list/plans { title, context?, goal?, deliverable?, steps?, sourceMemoId? } → 201 { plan }
 * Starts a draft plan by hand (hub PRD 14 C3). A "Review plan: …" item lands on the reviewer's list.
 */
import { json } from '@sveltejs/kit';
import { listActor, listBody } from '$lib/server/list/http';
import { planResponse } from '$lib/server/plans/http';
import { createDraftPlan } from '$lib/server/plans/service';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, locals }) => {
	const actor = listActor(locals, 'kanban:write');
	if (actor instanceof Response) return actor;
	const body = await listBody(request);
	if (body instanceof Response) return body;
	return planResponse(async () => {
		const sourceMemoId = typeof body.sourceMemoId === 'string' && body.sourceMemoId.trim() ? body.sourceMemoId.trim() : null;
		return json({ plan: await createDraftPlan(body, actor, { sourceMemoId, filedVia: 'ui' }) }, { status: 201 });
	});
};

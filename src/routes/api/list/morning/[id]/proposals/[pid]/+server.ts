/**
 * POST /api/list/morning/[id]/proposals/[pid] body { decision?, editedPayload? } → { synthesis }
 * Hub PRD 18 R19: accept, reject or reset one proposal and keep the reviewer's edit. Drafts only.
 * Nothing on any list changes here; that is Apply. Managers only, signed in.
 */
import { json } from '@sveltejs/kit';
import { listBody } from '$lib/server/list/http';
import { reviewerActor, synthesisResponse } from '$lib/server/synthesis/http';
import { decideProposal } from '$lib/server/synthesis/service';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, locals, params }) => {
	const actor = await reviewerActor(locals);
	if (actor instanceof Response) return actor;
	const body = await listBody(request);
	if (body instanceof Response) return body;
	return synthesisResponse(async () => json({ synthesis: await decideProposal(params.id, params.pid, { decision: body.decision, editedPayload: body.editedPayload }, actor) }));
};

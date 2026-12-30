/**
 * POST /api/list/morning/[id]/understand body { text } or { useNotes: true } → { synthesis, review }
 * Hub PRD 30 R3, R6: read what the reviewer typed or dictated, or the draft's unread review voice
 * notes, and add what was understood to the draft. It changes the draft only; nothing moves on a
 * list until Apply. What is sent is data for one model call, checked against known ids before it
 * is stored. A person does this: a key caller is refused (403 HUMAN_ONLY). Reviewers only.
 */
import { json } from '@sveltejs/kit';
import { listBody } from '$lib/server/list/http';
import { requireHuman } from '$lib/server/machine-actor';
import { reviewerActor, synthesisResponse } from '$lib/server/synthesis/http';
import { reviewView, understandReview } from '$lib/server/synthesis/review-voice';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, locals, params }) => {
	const gate = await requireHuman({ request, locals }, 'synthesis_review');
	if (!gate.ok) return gate.response;
	const actor = await reviewerActor(locals);
	if (actor instanceof Response) return actor;
	const body = await listBody(request);
	if (body instanceof Response) return body;
	return synthesisResponse(async () => {
		const synthesis = await understandReview(params.id, { text: body.text, useNotes: body.useNotes }, actor);
		return json({ synthesis, review: await reviewView(synthesis) });
	});
};

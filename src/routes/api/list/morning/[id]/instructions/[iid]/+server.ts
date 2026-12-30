/**
 * DELETE /api/list/morning/[id]/instructions/[iid] → { synthesis, review }
 * Hub PRD 30 R9 "Remove" and "Say It Again": take one understood instruction, or one unclear
 * sentence, out of the spoken review. It stays on the draft marked removed (R13). It changes the
 * draft only. A person does this: a key caller is refused (403 HUMAN_ONLY). Reviewers only.
 */
import { json } from '@sveltejs/kit';
import { requireHuman } from '$lib/server/machine-actor';
import { reviewerActor, synthesisResponse } from '$lib/server/synthesis/http';
import { removeInstruction, reviewView } from '$lib/server/synthesis/review-voice';
import type { RequestHandler } from './$types';

export const DELETE: RequestHandler = async ({ request, locals, params }) => {
	const gate = await requireHuman({ request, locals }, 'synthesis_review');
	if (!gate.ok) return gate.response;
	const actor = await reviewerActor(locals);
	if (actor instanceof Response) return actor;
	return synthesisResponse(async () => {
		const synthesis = await removeInstruction(params.id, params.iid, actor);
		return json({ synthesis, review: await reviewView(synthesis) });
	});
};

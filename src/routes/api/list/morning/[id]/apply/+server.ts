/**
 * POST /api/list/morning/[id]/apply → { synthesis, applied, failed, alreadyReviewed, notified, instructions }
 * Hub PRD 18 R20 and PRD 30 R11: the spoken review's instructions, then the accepted proposals, are
 * applied through the list and goals services with the reviewer as the actor; the day is marked
 * reviewed and each person whose list changed is told once. A person does this: a key caller is
 * refused (403 HUMAN_ONLY). Reviewers only (hub PRD 30 R14). A second call on a reviewed day
 * changes nothing.
 */
import { json } from '@sveltejs/kit';
import { requireHuman } from '$lib/server/machine-actor';
import { reviewerActor, synthesisResponse } from '$lib/server/synthesis/http';
import { applyReview } from '$lib/server/synthesis/review-voice';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, locals, params }) => {
	const gate = await requireHuman({ request, locals }, 'synthesis_apply');
	if (!gate.ok) return gate.response;
	const actor = await reviewerActor(locals);
	if (actor instanceof Response) return actor;
	return synthesisResponse(async () => json(await applyReview(params.id, actor)));
};

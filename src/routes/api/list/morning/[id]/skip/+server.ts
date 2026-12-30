/**
 * POST /api/list/morning/[id]/skip → { synthesis }
 * Hub PRD 18 R21: the day is marked reviewed with nothing applied. A person does this: a key
 * caller is refused (403 HUMAN_ONLY). Reviewers only (hub PRD 30 R14).
 */
import { json } from '@sveltejs/kit';
import { requireHuman } from '$lib/server/machine-actor';
import { reviewerActor, synthesisResponse } from '$lib/server/synthesis/http';
import { skipDay } from '$lib/server/synthesis/service';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, locals, params }) => {
	const gate = await requireHuman({ request, locals }, 'synthesis_apply');
	if (!gate.ok) return gate.response;
	const actor = await reviewerActor(locals);
	if (actor instanceof Response) return actor;
	return synthesisResponse(async () => json({ synthesis: await skipDay(params.id, actor) }));
};

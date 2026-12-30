/**
 * POST /api/list/morning/[id]/apply → { synthesis, applied, failed, alreadyReviewed }
 * Hub PRD 18 R20: the accepted proposals are applied through the list service with the reviewer
 * as the actor, and the day is marked reviewed. A person does this: a key caller is refused
 * (403 HUMAN_ONLY). Managers only. A second call on a reviewed day changes nothing.
 */
import { json } from '@sveltejs/kit';
import { requireHuman } from '$lib/server/machine-actor';
import { managerActor, synthesisResponse } from '$lib/server/synthesis/http';
import { applyAccepted } from '$lib/server/synthesis/service';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, locals, params }) => {
	const gate = await requireHuman({ request, locals }, 'synthesis_apply');
	if (!gate.ok) return gate.response;
	const actor = managerActor(locals);
	if (actor instanceof Response) return actor;
	return synthesisResponse(async () => json(await applyAccepted(params.id, actor)));
};

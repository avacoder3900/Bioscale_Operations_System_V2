/**
 * POST /api/list/morning/[id]/accept-pulls → { synthesis, accepted }
 * Hub PRD 25 R12 "Accept All Pulls": accepts every pending pull that came unchanged from the Now
 * plan. It changes the draft only; nothing moves on a list until Apply Accepted. Managers only.
 */
import { json } from '@sveltejs/kit';
import { managerActor, synthesisResponse } from '$lib/server/synthesis/http';
import { acceptPlanPulls } from '$lib/server/synthesis/service';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ locals, params }) => {
	const actor = managerActor(locals);
	if (actor instanceof Response) return actor;
	return synthesisResponse(async () => json(await acceptPlanPulls(params.id, actor)));
};

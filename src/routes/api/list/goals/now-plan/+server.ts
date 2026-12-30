/** GET /api/list/goals/now-plan → { plan } (pulls, overCap, needsCheck, unassigned, room, skipped, days), not applied. Management only. Hub PRD 23 R6e, R23. */
import { json } from '@sveltejs/kit';
import { goalManager, goalResponse } from '$lib/server/goals/http';
import { readNowPlan } from '$lib/server/goals/service';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals }) => {
	const actor = goalManager(locals);
	if (actor instanceof Response) return actor;
	return goalResponse(async () => json({ plan: await readNowPlan(actor) }));
};

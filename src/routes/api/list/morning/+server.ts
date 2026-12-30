/**
 * GET /api/list/morning?day=YYYY-MM-DD → { synthesis, context, days }
 * Hub PRD 18 §6: the morning draft for a day (default: the newest draft).
 * Managers only (list:manage or admin), signed in.
 */
import { json } from '@sveltejs/kit';
import { managerActor, synthesisResponse } from '$lib/server/synthesis/http';
import { getMorning, listDays, reviewContext } from '$lib/server/synthesis/service';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals, url }) => {
	const actor = managerActor(locals);
	if (actor instanceof Response) return actor;
	return synthesisResponse(async () => {
		const synthesis = await getMorning(url.searchParams.get('day'));
		return json({ synthesis, context: synthesis ? await reviewContext(synthesis) : null, days: await listDays() });
	});
};

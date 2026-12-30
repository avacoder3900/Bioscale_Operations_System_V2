/**
 * GET /api/list/morning?day=YYYY-MM-DD → { synthesis, context, review, days }
 * Hub PRD 18 §6: the morning draft for a day (default: the newest draft).
 * Reviewers only (hub_settings.reviewers; hub PRD 30 R14), signed in.
 */
import { json } from '@sveltejs/kit';
import { reviewerActor, synthesisResponse } from '$lib/server/synthesis/http';
import { getMorning, listDays, reviewContext } from '$lib/server/synthesis/service';
import { reviewView } from '$lib/server/synthesis/review-voice';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals, url }) => {
	const actor = await reviewerActor(locals);
	if (actor instanceof Response) return actor;
	return synthesisResponse(async () => {
		const synthesis = await getMorning(url.searchParams.get('day'));
		return json({ synthesis, context: synthesis ? await reviewContext(synthesis) : null, review: synthesis ? await reviewView(synthesis) : null, days: await listDays() });
	});
};

/**
 * GET /api/list/morning/[id] → { review: { draftId, day, status, sections } }
 * Hub PRD 30 R21: the review session reads its draft again. Session key only, and only the
 * session recorded on this draft as its review session (403 for any other session, a person's
 * cookie or another key). Read only. People read the draft through GET /api/list/morning.
 */
import { json } from '@sveltejs/kit';
import { draftForSession } from '$lib/server/synthesis/review-session';
import { sessionCaller, sessionResponse } from '$lib/server/synthesis/session-http';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ request, locals, params }) => {
	const sessionId = sessionCaller(request, locals);
	if (sessionId instanceof Response) return sessionId;
	return sessionResponse(async () => json(await draftForSession(params.id, sessionId)));
};

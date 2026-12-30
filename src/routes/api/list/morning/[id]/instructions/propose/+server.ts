/**
 * POST /api/list/morning/[id]/instructions/propose body { instructions: [...] } → { ok, count, dropped, taken }
 * Hub PRD 30 R21: the review session writes its proposed instruction list to the draft. Session
 * key only, and only the session recorded on this draft as its review session: any other session,
 * a person's cookie or another key gets 403. Every instruction is checked against known ids
 * (checkReview); the list replaces the one on the draft. Nothing else can be written from here:
 * no apply, no proposal decision, no list change. Apply stays with the reviewer.
 */
import { json } from '@sveltejs/kit';
import { proposeAsSession } from '$lib/server/synthesis/review-session';
import { sessionCaller, sessionResponse } from '$lib/server/synthesis/session-http';
import type { RequestHandler } from './$types';

const BODY_MAX = 256 * 1024;

export const POST: RequestHandler = async ({ request, locals, params }) => {
	const sessionId = sessionCaller(request, locals);
	if (sessionId instanceof Response) return sessionId;
	const raw = await request.text().catch(() => '');
	if (raw.length > BODY_MAX) return json({ ok: false, code: 'BAD_REQUEST', error: 'The list is too long.' }, { status: 413 });
	let body: unknown = null;
	try {
		body = JSON.parse(raw);
	} catch {
		return json({ ok: false, code: 'BAD_REQUEST', error: 'The body must be JSON.' }, { status: 400 });
	}
	return sessionResponse(async () => json(await proposeAsSession(params.id, sessionId, body)));
};

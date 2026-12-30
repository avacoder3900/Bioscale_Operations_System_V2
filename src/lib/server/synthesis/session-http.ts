/**
 * Request plumbing for the two routes a review session may call (hub PRD 30 R21): the session
 * key check, and the refusals. A person's cookie or any other key is refused with 403; a
 * request with no credentials at all gets 401. The cookie is never used to let a call in.
 */
import { json } from '@sveltejs/kit';
import { authenticateSession } from '$lib/server/hub/session-key';
import { MalformedReview } from './review-check';
import { ReviewSessionRefused } from './review-session';
import { synthesisResponse } from './http';

const KEY_HEADERS = ['x-api-key', 'x-agent-api-key', 'x-bims-internal'];

/** The calling session's id, or the response to send back. */
export function sessionCaller(request: Request, locals: App.Locals): string | Response {
	const auth = authenticateSession(request);
	if (auth.ok) return auth.sessionId;
	if (!auth.presented && (locals.user || KEY_HEADERS.some((h) => request.headers.has(h)))) {
		return json({ ok: false, code: 'SESSION_ONLY', error: 'Only the review session of this draft can do this.' }, { status: 403 });
	}
	return json({ ok: false, error: auth.error }, { status: auth.status });
}

export async function sessionResponse(run: () => Promise<Response>): Promise<Response> {
	return synthesisResponse(async () => {
		try {
			return await run();
		} catch (e) {
			if (e instanceof ReviewSessionRefused) return json({ ok: false, code: e.code, error: e.message }, { status: e.status });
			if (e instanceof MalformedReview) return json({ ok: false, code: 'BAD_REQUEST', error: 'The body must be { "instructions": [ ... ] }.' }, { status: 400 });
			throw e;
		}
	});
}

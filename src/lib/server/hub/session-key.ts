/**
 * A key for one agent session (hub PRD 30 R21): HMAC-SHA256 of the session id under
 * `HUB_RUNNER_KEY`. The runner derives it for a session it holds and presents it as
 * `Authorization: Bearer <key>` with `X-Hub-Session-Id`; BIMS derives the same value and
 * compares in constant time. Nothing is stored, and the runner key itself is not accepted
 * where a session key is asked for.
 *
 * A session key says which session is calling. What that session may touch is decided by
 * the route (for the morning review: only the draft that records it as its review session).
 * Cookies are never looked at here.
 */
import { createHmac } from 'node:crypto';
import { env } from '$env/dynamic/private';
import { safeEqual } from './runner-auth.js';

const LABEL = 'hub-session-key:v1:';
const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function sessionKeyFor(runnerKey: string, sessionId: string): string {
	return createHmac('sha256', runnerKey).update(LABEL + sessionId).digest('hex');
}

export type SessionAuth =
	| { ok: true; sessionId: string }
	/** `presented`: false when the request carried no bearer key at all. */
	| { ok: false; status: 401 | 503; error: string; presented: boolean };

export function checkSessionAuth(headers: Headers, runnerKey: string | undefined | null): SessionAuth {
	const match = /^Bearer\s+(.+)$/i.exec((headers.get('authorization') ?? '').trim());
	if (!match) return { ok: false, status: 401, error: 'Unauthorized', presented: false };
	if (!runnerKey) return { ok: false, status: 503, error: 'Runner key not configured.', presented: true };
	const sessionId = (headers.get('x-hub-session-id') ?? '').trim();
	if (!SESSION_ID.test(sessionId) || !safeEqual(match[1].trim(), sessionKeyFor(runnerKey, sessionId))) {
		return { ok: false, status: 401, error: 'Unauthorized', presented: true };
	}
	return { ok: true, sessionId };
}

export function authenticateSession(request: Request): SessionAuth {
	return checkSessionAuth(request.headers, env.HUB_RUNNER_KEY || process.env.HUB_RUNNER_KEY);
}

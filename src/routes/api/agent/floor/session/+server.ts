/**
 * POST /api/agent/floor/session {sessionId} (Read-Only Floor, 2026-12-11), floor key
 * only (FLOOR_SYNC_KEY, else AGENT_API_KEY). The floor's session check: the id is
 * the SHA-256 of the cookie token (the token is never sent). The cloud does the
 * expiry, renewal and inactive-user rules as for its own cookies.
 * 200 {session: {id, userId, expiresAt}, user} (no password fields), or
 * {session: null, user: null}.
 */
import { json } from '@sveltejs/kit';
import { requireFloorSyncKey } from '$lib/server/floor/sync-auth';
import { SESSION_ID_RE, readSmallJson, sessionForFloor } from '$lib/server/floor/cloud-auth';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request }) => {
	requireFloorSyncKey(request);
	const body = await readSmallJson(request);
	const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : '';
	if (!SESSION_ID_RE.test(sessionId)) return json({ error: 'Bad Session Id' }, { status: 400 });
	try {
		return json(await sessionForFloor(sessionId));
	} catch (e) {
		console.error('[floor session]', e instanceof Error ? e.name : 'error');
		return json({ error: 'Session Not Checked' }, { status: 503 });
	}
};

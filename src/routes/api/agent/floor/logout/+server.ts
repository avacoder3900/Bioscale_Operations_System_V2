/**
 * POST /api/agent/floor/logout {sessionId} (Read-Only Floor, 2026-12-11), floor
 * key only (FLOOR_SYNC_KEY, else AGENT_API_KEY). Deletes the session the floor's
 * cookie names (by its id, the token's SHA-256). 200 {ok: true}.
 */
import { json } from '@sveltejs/kit';
import { requireFloorSyncKey } from '$lib/server/floor/sync-auth';
import { SESSION_ID_RE, logoutForFloor, readSmallJson } from '$lib/server/floor/cloud-auth';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request }) => {
	requireFloorSyncKey(request);
	const body = await readSmallJson(request);
	const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : '';
	if (!SESSION_ID_RE.test(sessionId)) return json({ error: 'Bad Session Id' }, { status: 400 });
	try {
		await logoutForFloor(sessionId);
		return json({ ok: true });
	} catch (e) {
		console.error('[floor logout]', e instanceof Error ? e.name : 'error');
		return json({ error: 'Logout Not Recorded' }, { status: 503 });
	}
};

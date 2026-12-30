/**
 * POST /api/agent/floor/login {username, password, clientIp} (Read-Only Floor,
 * 2026-12-11), floor key only (FLOOR_SYNC_KEY, else AGENT_API_KEY). The login
 * page's checks, rate limited; the session is made here and the floor sets the
 * cookie. 200 {token, expiresAt, user} (no password fields); 400 / 403 / 429
 * {error} with the login page's wording. Nothing here is logged but the outcome.
 */
import { json } from '@sveltejs/kit';
import { requireFloorSyncKey } from '$lib/server/floor/sync-auth';
import { loginForFloor, readSmallJson } from '$lib/server/floor/cloud-auth';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request }) => {
	requireFloorSyncKey(request);
	const body = await readSmallJson(request);
	if (!body) return json({ error: 'Body Must Be Small JSON' }, { status: 400 });
	try {
		const r = await loginForFloor(body.username, body.password, body.clientIp);
		if (r.ok) return json({ token: r.token, expiresAt: r.expiresAt, user: r.user });
		return json({ error: r.error }, { status: r.status, headers: r.retryAfter ? { 'retry-after': String(r.retryAfter) } : {} });
	} catch (e) {
		console.error('[floor login]', e instanceof Error ? e.name : 'error');
		return json({ error: 'An unexpected error occurred' }, { status: 503 });
	}
};

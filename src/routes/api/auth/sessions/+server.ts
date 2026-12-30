/**
 * GET    /api/auth/sessions            → { sessions: [{ id6, userAgent, ip, createdAt, lastUsedAt, current }] }
 * DELETE /api/auth/sessions?others=1   → { ok, ended }   ("Sign out everywhere else")
 */
import { json } from '@sveltejs/kit';
import { endOtherSessions, listOwnSessions } from '$lib/server/account';
import { requestClient } from '$lib/server/auth-events';
import { unauthorized } from '$lib/server/passkeys/http';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals }) => {
	if (!locals.user || !locals.session) return unauthorized();
	return json({ sessions: await listOwnSessions(String(locals.user._id), locals.session._id) });
};

export const DELETE: RequestHandler = async (event) => {
	if (!event.locals.user || !event.locals.session) return unauthorized();
	if (event.url.searchParams.get('others') !== '1') return json({ error: 'Use ?others=1, or name one session' }, { status: 400 });
	return json({ ok: true, ended: await endOtherSessions(event.locals, requestClient(event)) });
};

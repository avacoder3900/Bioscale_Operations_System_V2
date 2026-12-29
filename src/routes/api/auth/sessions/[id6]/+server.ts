/** DELETE /api/auth/sessions/[id6] → { ok }. Ends one of the user's own sessions. */
import { json } from '@sveltejs/kit';
import { endOwnSession } from '$lib/server/account';
import { requestClient } from '$lib/server/auth-events';
import { unauthorized } from '$lib/server/passkeys/http';
import type { RequestHandler } from './$types';

export const DELETE: RequestHandler = async (event) => {
	if (!event.locals.user || !event.locals.session) return unauthorized();
	const ended = await endOwnSession(event.locals, event.params.id6, requestClient(event));
	if (!ended) return json({ error: 'Session not found' }, { status: 404 });
	return json({ ok: true });
};

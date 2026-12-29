/** POST /api/auth/password { current, next } → { ok }. Ends the user's other sessions (PRD 02 R9–R10). */
import { json } from '@sveltejs/kit';
import { changeOwnPassword, PasswordWeakError } from '$lib/server/account';
import { requestClient } from '$lib/server/auth-events';
import { authErrorResponse, readJsonBody, unauthorized } from '$lib/server/passkeys/http';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async (event) => {
	if (!event.locals.user || !event.locals.session) return unauthorized();
	const body = await readJsonBody(event.request);
	try {
		const r = await changeOwnPassword(event.locals, body?.current, body?.next, requestClient(event));
		return json({ ok: true, sessionsEnded: r.sessionsEnded });
	} catch (e) {
		if (e instanceof PasswordWeakError) return json({ error: e.message, code: 'PASSWORD_WEAK', problems: e.problems }, { status: 400 });
		return authErrorResponse(e);
	}
};

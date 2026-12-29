/** POST /api/auth/stepup/password { password } → { ok, validUntil: null } (a password step-up is never remembered). */
import { json } from '@sveltejs/kit';
import { requestClient } from '$lib/server/auth-events';
import { verifyPasswordStepUp } from '$lib/server/step-up';
import { authErrorResponse, readJsonBody, unauthorized } from '$lib/server/passkeys/http';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async (event) => {
	if (!event.locals.user || !event.locals.session) return unauthorized();
	const body = await readJsonBody(event.request);
	try {
		await verifyPasswordStepUp(event.locals, body?.password, requestClient(event));
		return json({ ok: true, validUntil: null });
	} catch (e) {
		return authErrorResponse(e);
	}
};

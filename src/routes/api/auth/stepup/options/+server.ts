/** POST /api/auth/stepup/options → WebAuthn request options for the user's passkeys (PRD 02 R20). */
import { json } from '@sveltejs/kit';
import { authenticationOptions } from '$lib/server/passkeys/service';
import { livePasskeyDeps, passkeyCtx } from '$lib/server/passkeys/live';
import { authErrorResponse, unauthorized } from '$lib/server/passkeys/http';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async (event) => {
	if (!event.locals.user || !event.locals.session) return unauthorized();
	try {
		return json(await authenticationOptions(passkeyCtx(event), livePasskeyDeps));
	} catch (e) {
		return authErrorResponse(e);
	}
};

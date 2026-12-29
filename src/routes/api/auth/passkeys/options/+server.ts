/** POST /api/auth/passkeys/options → WebAuthn creation options. Needs a password step-up in the last 5 minutes (PRD 02 R19). */
import { json } from '@sveltejs/kit';
import { registrationOptions } from '$lib/server/passkeys/service';
import { livePasskeyDeps, passkeyCtx } from '$lib/server/passkeys/live';
import { authErrorResponse, unauthorized } from '$lib/server/passkeys/http';
import { requireStepUp, STEP_UP_PASSWORD_RECENT_MS } from '$lib/server/step-up';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async (event) => {
	if (!event.locals.user || !event.locals.session) return unauthorized();
	try {
		requireStepUp(event.locals, { maxAgeMs: STEP_UP_PASSWORD_RECENT_MS, allow: ['password'] });
		return json(await registrationOptions(passkeyCtx(event), livePasskeyDeps));
	} catch (e) {
		return authErrorResponse(e);
	}
};

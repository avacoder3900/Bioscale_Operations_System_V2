/**
 * GET  /api/auth/passkeys → { passkeys: [{ id, name, createdAt, lastUsedAt, transports }] } (never the key)
 * POST /api/auth/passkeys { response, name } → { passkey }. Needs a password step-up in the last 5 minutes (PRD 02 R19).
 */
import { json } from '@sveltejs/kit';
import { verifyRegistration, viewPasskey } from '$lib/server/passkeys/service';
import { livePasskeyDeps, passkeyCtx } from '$lib/server/passkeys/live';
import { authErrorResponse, readJsonBody, unauthorized } from '$lib/server/passkeys/http';
import { requireStepUp, STEP_UP_PASSWORD_RECENT_MS } from '$lib/server/step-up';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals }) => {
	if (!locals.user || !locals.session) return unauthorized();
	return json({ passkeys: (await livePasskeyDeps.list(String(locals.user._id))).map(viewPasskey) });
};

export const POST: RequestHandler = async (event) => {
	if (!event.locals.user || !event.locals.session) return unauthorized();
	const body = await readJsonBody(event.request);
	try {
		requireStepUp(event.locals, { maxAgeMs: STEP_UP_PASSWORD_RECENT_MS, allow: ['password'] });
		const passkey = await verifyRegistration(passkeyCtx(event), body?.response, body?.name, livePasskeyDeps);
		return json({ passkey });
	} catch (e) {
		return authErrorResponse(e);
	}
};

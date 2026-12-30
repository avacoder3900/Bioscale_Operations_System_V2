/**
 * GET  /api/auth/stepup → { hasPasskey, passkeys, methods, validUntil, passwordFallbackUntil }
 *      What the spawn dialog needs to choose its second step.
 * POST /api/auth/stepup  body = the browser's assertion → { ok, validUntil } (PRD 02 R20)
 */
import { json } from '@sveltejs/kit';
import { verifyAuthentication } from '$lib/server/passkeys/service';
import { livePasskeyDeps, passkeyCount, passkeyCtx } from '$lib/server/passkeys/live';
import { authErrorResponse, readJsonBody, unauthorized } from '$lib/server/passkeys/http';
import { passkeyStepUpValidUntil, passwordFallbackUntil, spawnStepUpMethods, STEP_UP_PASSKEY_WINDOW_MS } from '$lib/server/step-up';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals }) => {
	if (!locals.user || !locals.session) return unauthorized();
	const count = await passkeyCount(String(locals.user._id));
	return json({
		hasPasskey: count > 0,
		passkeys: count,
		methods: spawnStepUpMethods(),
		validUntil: passkeyStepUpValidUntil(locals.session.stepUp)?.toISOString() ?? null,
		passwordFallbackUntil: new Date(passwordFallbackUntil()).toISOString()
	});
};

export const POST: RequestHandler = async (event) => {
	if (!event.locals.user || !event.locals.session) return unauthorized();
	const body = await readJsonBody(event.request);
	try {
		const stepUp = await verifyAuthentication(passkeyCtx(event), body?.response ?? body, livePasskeyDeps);
		return json({ ok: true, validUntil: new Date(stepUp.at.getTime() + STEP_UP_PASSKEY_WINDOW_MS).toISOString() });
	} catch (e) {
		return authErrorResponse(e);
	}
};

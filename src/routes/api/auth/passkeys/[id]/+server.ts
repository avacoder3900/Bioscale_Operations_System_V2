/**
 * DELETE /api/auth/passkeys/[id]            → { ok }  the owner, after a step-up (PRD 02 R21)
 * DELETE /api/auth/passkeys/[id]?user=<id>  → { ok }  an admin (user:write) removing someone else's
 * PATCH  /api/auth/passkeys/[id] { name }   → { ok }  rename one's own
 */
import { json } from '@sveltejs/kit';
import { hasPermission } from '$lib/server/permissions';
import { removePasskey, renamePasskey } from '$lib/server/passkeys/service';
import { livePasskeyDeps, passkeyCtx } from '$lib/server/passkeys/live';
import { authErrorResponse, readJsonBody, unauthorized } from '$lib/server/passkeys/http';
import { StepUpError, stepUpValid, STEP_UP_PASSKEY_WINDOW_MS, STEP_UP_PASSWORD_RECENT_MS } from '$lib/server/step-up';
import type { RequestHandler } from './$types';

export const DELETE: RequestHandler = async (event) => {
	const { user, session } = event.locals;
	if (!user || !session) return unauthorized();
	const ownerId = event.url.searchParams.get('user') || String(user._id);
	try {
		if (ownerId !== String(user._id)) {
			if (!hasPermission(user, 'user:write')) return json({ error: 'Only an administrator can remove another person’s passkey' }, { status: 403 });
		} else {
			// The owner: a passkey confirmation in the last 12 hours, or the password in the last 5 minutes.
			const ok =
				stepUpValid(session.stepUp, { maxAgeMs: STEP_UP_PASSKEY_WINDOW_MS, allow: ['passkey'] }) ||
				stepUpValid(session.stepUp, { maxAgeMs: STEP_UP_PASSWORD_RECENT_MS, allow: ['password'] });
			if (!ok) throw new StepUpError(403, 'STEP_UP_REQUIRED', 'Confirm it is you to remove a passkey', { methods: ['passkey', 'password'] });
		}
		await removePasskey(passkeyCtx(event), ownerId, event.params.id, livePasskeyDeps);
		return json({ ok: true });
	} catch (e) {
		return authErrorResponse(e);
	}
};

export const PATCH: RequestHandler = async (event) => {
	if (!event.locals.user || !event.locals.session) return unauthorized();
	const body = await readJsonBody(event.request);
	try {
		await renamePasskey(passkeyCtx(event), event.params.id, body?.name, livePasskeyDeps);
		return json({ ok: true });
	} catch (e) {
		return authErrorResponse(e);
	}
};

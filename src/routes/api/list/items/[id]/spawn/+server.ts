/**
 * POST /api/list/items/[id]/spawn  body { password? } → { session }
 * Asks for an agent session on a list item. Needs `agent:run` (admins pass), the off
 * switch on, and a second sign-in step on THIS browser session (PRD 02 R15):
 *
 *   passkey   confirmed through POST /api/auth/stepup in the last 12 hours. The body
 *             carries no password.
 *   password  `{ password }`, checked on every call and never remembered. Accepted
 *             only during the fallback period (30 days after passkeys shipped); after
 *             it, spawning needs a passkey.
 *
 * 403 { code: 'STEP_UP_REQUIRED', methods, hasPasskey } — no step that counts yet
 * 403 { code: 'STEP_UP_FAILED' }                        — wrong password
 * 429 { code: 'RATE_LIMITED' }                          — five wrong passwords in 15 minutes
 */
import { json } from '@sveltejs/kit';
import { hasPermission } from '$lib/server/permissions';
import { requestSession, getSpawnEnabled, HubError } from '$lib/server/hub/sessions';
import {
	verifyPasswordStepUp,
	requireStepUp,
	spawnStepUpMethods,
	StepUpError,
	stepUpErrorResponse,
	STEP_UP_PASSKEY_WINDOW_MS
} from '$lib/server/hub/password';
import { requestClient } from '$lib/server/auth-events';
import { passkeyCount } from '$lib/server/passkeys/live';
import { requireHuman } from '$lib/server/machine-actor';
import { checkSpawnWorkArea } from '$lib/server/hub/work-areas';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async (event) => {
	const { request, locals, params } = event;
	// PRD 01: a key cannot request a session; only a signed-in person can (403 HUMAN_ONLY, audited).
	const gate = await requireHuman({ request, locals }, 'hub_spawn');
	if (!gate.ok) return gate.response;
	const user = gate.user;
	if (!locals.session) return json({ error: 'Unauthorized' }, { status: 401 });
	if (!hasPermission(user, 'agent:run')) {
		const message = "You don't have permission to start agent sessions.";
		return json({ message, error: message, code: 'no_permission' }, { status: 403 });
	}
	if (!(await getSpawnEnabled())) {
		const message = 'Agent sessions are switched off.'; // PRD 07 R3
		return json({ message, error: message, code: 'spawn_off' }, { status: 409 });
	}
	const body = await request.json().catch(() => null);
	const password = typeof body?.password === 'string' && body.password ? body.password : null;
	const methods = spawnStepUpMethods();

	try {
		if (password && methods.includes('password')) {
			// Every call: a password step-up is never remembered.
			await verifyPasswordStepUp(locals, password, requestClient(event));
		} else {
			// Only a passkey confirmation is remembered; an earlier password step-up on this session does not count.
			requireStepUp(locals, { maxAgeMs: STEP_UP_PASSKEY_WINDOW_MS, allow: ['passkey'] });
		}
	} catch (e) {
		if (!(e instanceof StepUpError)) throw e;
		if (e.code === 'STEP_UP_REQUIRED') {
			const hasPasskey = (await passkeyCount(String(user._id))) > 0;
			const message = password
				? 'Password re-entry is no longer accepted for starting sessions. Confirm with your passkey.'
				: hasPasskey
					? 'Confirm with your passkey to start a session'
					: methods.includes('password')
						? 'Re-enter your BIMS password to start a session'
						: 'Starting a session needs a passkey. Add one on your account page.';
			return stepUpErrorResponse(new StepUpError(403, 'STEP_UP_REQUIRED', message, { methods, hasPasskey }));
		}
		return stepUpErrorResponse(e);
	}

	// PRD 11 R4: the area the session will get (optional override in the body) may need an extra permission.
	const area = await checkSpawnWorkArea(user, params.id, body?.workArea);
	if (!area.ok) return json({ message: area.error, error: area.error, code: area.code }, { status: area.status });

	try {
		const session = await requestSession(params.id, { _id: String(user._id), username: user.username }, { workArea: area.workArea });
		return json({ session }, { status: 201 }); // PRD 07 R8
	} catch (e) {
		if (e instanceof HubError) return json({ message: e.message, error: e.message, ...e.body }, { status: e.status });
		throw e;
	}
};

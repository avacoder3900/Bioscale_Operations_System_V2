/**
 * What every "start a session" route checks after the human-only gate (PRD 07 R3, R5; PRD 02 R15):
 * a browser session, `agent:run`, the off switch, and the second sign-in step on THIS browser
 * session. Shared by Spawn on a list item and Talk It Through on the morning review, so the two
 * cannot drift apart.
 *
 *   passkey   confirmed through POST /api/auth/stepup in the last 12 hours; the body carries no password.
 *   password  `{ password }`, checked on every call and never remembered; accepted only during the
 *             fallback period.
 *
 * Returns the response to send back, or null when the person may start a session.
 */
import { json, type RequestEvent } from '@sveltejs/kit';
import { hasPermission } from '$lib/server/permissions';
import { getSpawnEnabled } from './sessions';
import { verifyPasswordStepUp, requireStepUp, spawnStepUpMethods, StepUpError, stepUpErrorResponse, STEP_UP_PASSKEY_WINDOW_MS } from './password';
import { requestClient } from '$lib/server/auth-events';
import { passkeyCount } from '$lib/server/passkeys/live';

export async function spawnGate(event: RequestEvent, user: { _id: unknown; username: string }, body: { password?: unknown } | null): Promise<Response | null> {
	const { locals } = event;
	if (!locals.session) return json({ error: 'Unauthorized' }, { status: 401 });
	if (!hasPermission(user as any, 'agent:run')) {
		const message = "You don't have permission to start agent sessions.";
		return json({ message, error: message, code: 'no_permission' }, { status: 403 });
	}
	if (!(await getSpawnEnabled())) {
		const message = 'Agent sessions are switched off.'; // PRD 07 R3
		return json({ message, error: message, code: 'spawn_off' }, { status: 409 });
	}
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
	return null;
}

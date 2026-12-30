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
import { requestSession, HubError } from '$lib/server/hub/sessions';
import { spawnGate } from '$lib/server/hub/spawn-gate';
import { requireHuman } from '$lib/server/machine-actor';
import { checkSpawnWorkArea } from '$lib/server/hub/work-areas';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async (event) => {
	const { request, locals, params } = event;
	// PRD 01: a key cannot request a session; only a signed-in person can (403 HUMAN_ONLY, audited).
	const gate = await requireHuman({ request, locals }, 'hub_spawn');
	if (!gate.ok) return gate.response;
	const user = gate.user;
	const body = await request.json().catch(() => null);
	// Browser session, `agent:run`, the off switch, the second sign-in step.
	const refused = await spawnGate(event, user, body);
	if (refused) return refused;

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

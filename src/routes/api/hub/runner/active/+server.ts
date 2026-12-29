/** GET /api/hub/runner/active → { sessions: [{ ...session, stop }] } this runner should have alive. Runner key only. */
import { json } from '@sveltejs/kit';
import { authenticateRunner } from '$lib/server/hub/runner-auth';
import { runnerActiveSessions } from '$lib/server/hub/sessions';
import { touchRunnerSeen } from '$lib/server/hub/settings';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ request }) => {
	const auth = authenticateRunner(request);
	if (!auth.ok) return json({ message: auth.error, error: auth.error }, { status: auth.status });
	await touchRunnerSeen(auth.runnerId);
	return json({ sessions: await runnerActiveSessions(auth.runnerId) });
};

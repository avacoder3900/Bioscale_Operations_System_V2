/**
 * POST /api/hub/runner/report → { ok, stop }. Runner key only.
 * 200 when the report was taken, also for a session BIMS already closed (then `stop` is true).
 * 404 (unknown session) and 409 (illegal move, or another runner's session) answer
 * { ok: false, stop: true, status, message }: the runner should end that session.
 */
import { json } from '@sveltejs/kit';
import { authenticateRunner } from '$lib/server/hub/runner-auth';
import { reportSession } from '$lib/server/hub/sessions';
import { touchRunnerSeen } from '$lib/server/hub/settings';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request }) => {
	const auth = authenticateRunner(request);
	if (!auth.ok) return json({ message: auth.error, error: auth.error }, { status: auth.status });
	await touchRunnerSeen(auth.runnerId);
	const body = await request.json().catch(() => null);
	if (!body || typeof body.sessionId !== 'string' || typeof body.status !== 'string') {
		const message = 'sessionId and status are required';
		return json({ ok: false, stop: false, message, error: message }, { status: 400 });
	}
	const { httpStatus, ...result } = await reportSession(auth.runnerId, body);
	return json({ ...result, ...(result.error ? { message: result.error } : {}) }, { status: httpStatus });
};

/**
 * POST /api/hub/runner/claim body { capacity, forUsername? } → { session | null }. Runner key only.
 * A call with capacity 0 claims nothing but still counts as "runner seen" (PRD 07 R12).
 */
import { json } from '@sveltejs/kit';
import { authenticateRunner, cleanForUsername } from '$lib/server/hub/runner-auth';
import { claimSession } from '$lib/server/hub/sessions';
import { touchRunnerSeen } from '$lib/server/hub/settings';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request }) => {
	const auth = authenticateRunner(request);
	if (!auth.ok) return json({ message: auth.error, error: auth.error }, { status: auth.status });
	await touchRunnerSeen(auth.runnerId);
	const body = await request.json().catch(() => null);
	const capacity = body?.capacity === undefined ? 1 : Number(body.capacity);
	return json({ session: await claimSession(auth.runnerId, capacity, cleanForUsername(body?.forUsername)) });
};

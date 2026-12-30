/**
 * POST /api/hub/runner/notes/<id>/delivered { undeliverable? } → { ok, note }. Runner key only
 * (hub PRD 17 R14). `undeliverable: true` records that the session could not be told (R10).
 */
import { json } from '@sveltejs/kit';
import { authenticateRunner } from '$lib/server/hub/runner-auth';
import { markDelivered } from '$lib/server/hub/session-notes';
import { touchRunnerSeen } from '$lib/server/hub/settings';
import { noteFailure } from '../../http';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, params }) => {
	const auth = authenticateRunner(request);
	if (!auth.ok) return json({ message: auth.error, error: auth.error }, { status: auth.status });
	await touchRunnerSeen(auth.runnerId);
	const body = await request.json().catch(() => null);
	try {
		return json({ ok: true, note: await markDelivered(auth.runnerId, params.id, { undeliverable: body?.undeliverable === true }) });
	} catch (e) {
		return noteFailure(e);
	}
};

/** GET /api/hub/runner/notes/inbox?sessionId= → { notes } not yet written to that session's INBOX. Runner key only (hub PRD 17 R14). */
import { json } from '@sveltejs/kit';
import { authenticateRunner } from '$lib/server/hub/runner-auth';
import { inboxFor } from '$lib/server/hub/session-notes';
import { touchRunnerSeen } from '$lib/server/hub/settings';
import { noteFailure } from '../http';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ request, url }) => {
	const auth = authenticateRunner(request);
	if (!auth.ok) return json({ message: auth.error, error: auth.error }, { status: auth.status });
	await touchRunnerSeen(auth.runnerId);
	try {
		return json({ ok: true, notes: await inboxFor(auth.runnerId, url.searchParams.get('sessionId') ?? '') });
	} catch (e) {
		return noteFailure(e);
	}
};

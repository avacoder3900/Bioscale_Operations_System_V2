/**
 * POST /api/hub/runner/notes { sessionId, kind, text, toSessionName?, inReplyTo? } → { ok, note }.
 * Runner key only (hub PRD 17 R13). Refusals answer { ok: false, code, message }:
 * SECRET_SUSPECTED 422, NOT_RELATED 409, TARGET_NOT_FOUND 404, QUESTION_LIMIT 429, QUESTION_OPEN 409.
 * There is no edit or delete: notes are append-only.
 */
import { json } from '@sveltejs/kit';
import { authenticateRunner } from '$lib/server/hub/runner-auth';
import { postNote } from '$lib/server/hub/session-notes';
import { touchRunnerSeen } from '$lib/server/hub/settings';
import { noteFailure } from './http';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request }) => {
	const auth = authenticateRunner(request);
	if (!auth.ok) return json({ message: auth.error, error: auth.error }, { status: auth.status });
	await touchRunnerSeen(auth.runnerId);
	const body = await request.json().catch(() => null);
	try {
		return json({ ok: true, note: await postNote(auth.runnerId, body) });
	} catch (e) {
		return noteFailure(e);
	}
};

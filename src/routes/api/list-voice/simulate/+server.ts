/**
 * POST /api/list-voice/simulate — dev only (hub PRD 06 §7).
 *
 * Sends a made-up note down the same path as the Voicenotes webhook, with the
 * shared `voicenotes` service user as the key's owner, and waits for its effect.
 * Admin only, and only when MONGODB_URI points at this machine: on any other
 * database the route answers 404, as if it did not exist.
 *
 * Body: { title, transcript, noteId?, tags?, durationSec?, recordedAt?, event? }
 * → { outcome, memoId, effect }
 */
import { json } from '@sveltejs/kit';
import { connectDB, User, generateId } from '$lib/server/db';
import { isAdmin } from '$lib/server/permissions';
import { processVoicenote, isLocalDatabase } from '$lib/server/voice-memos/pipeline';
import { SERVICE_USERNAME } from '$lib/server/voice-memos/ingest';
import { jsonBody, voiceResponse } from '$lib/server/voice-memos/http';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, locals }) => {
	if (!isLocalDatabase()) return json({ error: 'Not found' }, { status: 404 });
	if (!locals.user) return json({ error: 'Unauthorized' }, { status: 401 });
	if (!isAdmin(locals.user)) return json({ error: 'Admins only' }, { status: 403 });

	const b = await jsonBody(request);
	const title = typeof b.title === 'string' ? b.title : '';
	const transcript = typeof b.transcript === 'string' ? b.transcript : '';
	if (!title.trim() && !transcript.trim()) return json({ error: 'Give a title or a transcript' }, { status: 400 });

	await connectDB();
	const svc: any = await User.findOne({ username: SERVICE_USERNAME, isActive: true }).select('_id username').lean();
	const keyOwner = svc ? { _id: String(svc._id), username: String(svc.username) } : { _id: 'system', username: SERVICE_USERNAME };

	const payload = {
		event: typeof b.event === 'string' && b.event ? b.event : 'recording.created',
		timestamp: new Date().toISOString(),
		data: {
			id: typeof b.noteId === 'string' && b.noteId.trim() ? b.noteId.trim() : `sim-${generateId()}`,
			title,
			transcript,
			...(Array.isArray(b.tags) ? { tags: b.tags } : {}),
			...(b.durationSec !== undefined && b.durationSec !== null && b.durationSec !== '' ? { duration: Number(b.durationSec) } : {}),
			...(typeof b.recordedAt === 'string' && b.recordedAt ? { created_at: b.recordedAt } : {})
		},
		simulated: true
	};
	return voiceResponse(async () => {
		const r = await processVoicenote({ body: payload, keyOwner, awaitEffects: true });
		return json({ outcome: r.outcome, memoId: r.memoId ?? null, effect: r.effect ?? null });
	});
};

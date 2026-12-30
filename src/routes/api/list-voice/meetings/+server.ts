/**
 * POST /api/list-voice/meetings { title, date?: 'YYYY-MM-DD', transcript } → 201 { memoId, effect, working }
 * Hub PRD 14 C3 "Add a meeting": a transcript pasted in becomes a meeting note and takes the same path
 * as one from the voice app. With an LLM key the parse carries on after the response (`working: true`);
 * without one the meeting is stored with empty parts ("not parsed yet").
 */
import { json } from '@sveltejs/kit';
import { runAfterResponse } from '$lib/server/after-response';
import { voiceResponse, voiceUser } from '$lib/server/voice-memos/http';
import { addPastedMeeting, runMeetingEffect } from '$lib/server/voice-memos/meeting-service';
import type { RequestHandler } from './$types';

/** A transcript at the processing limit, in JSON, with room to spare. */
const MAX_BODY = 600 * 1024;

export const POST: RequestHandler = async ({ request, locals }) => {
	const user = voiceUser(locals, 'kanban:write');
	if (user instanceof Response) return user;
	const text = await request.text().catch(() => '');
	if (new TextEncoder().encode(text).length > MAX_BODY) return json({ error: 'That transcript is too long. Split it into two meetings.' }, { status: 413 });
	let body: Record<string, unknown> = {};
	try {
		const b = JSON.parse(text);
		if (b && typeof b === 'object' && !Array.isArray(b)) body = b;
	} catch {
		return json({ error: 'Send a JSON object.' }, { status: 400 });
	}
	return voiceResponse(async () => {
		const { memoId } = await addPastedMeeting(body, user);
		const { effect, pending } = await runMeetingEffect(memoId);
		if (pending) runAfterResponse(pending);
		return json({ memoId, effect, working: !!pending }, { status: 201 });
	});
};

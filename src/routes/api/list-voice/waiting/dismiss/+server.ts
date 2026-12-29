/** POST /api/list-voice/waiting/dismiss { memoId } → { ok } — the speaker (or an admin) hides a note's unresolved lines (hub PRD 06 R36). */
import { json } from '@sveltejs/kit';
import { dismissUnresolved } from '$lib/server/voice-memos/waiting';
import { jsonBody, voiceResponse, voiceUser } from '$lib/server/voice-memos/http';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, locals }) => {
	const user = voiceUser(locals, 'kanban:read');
	if (user instanceof Response) return user;
	const body = await jsonBody(request);
	if (typeof body.memoId !== 'string' || !body.memoId) return json({ error: 'Missing memoId' }, { status: 400 });
	return voiceResponse(async () => json(await dismissUnresolved(body.memoId, user)));
};

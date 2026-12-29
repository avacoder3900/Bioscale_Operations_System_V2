/**
 * GET /api/list-voice/waiting → { pending, unresolved } — the "Waiting for you" strip on /list (hub PRD 06 §8).
 * pending: end-of-day changes the viewer may decide because they spoke the note or own the item
 * (decide with POST /api/list-voice/proposals/[kanbanMemoId]). unresolved: lines the parser could not place (R36).
 */
import { json } from '@sveltejs/kit';
import { loadWaiting } from '$lib/server/voice-memos/waiting';
import { voiceResponse, voiceUser } from '$lib/server/voice-memos/http';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals }) => {
	const user = voiceUser(locals, 'kanban:read');
	if (user instanceof Response) return user;
	return voiceResponse(async () => json(JSON.parse(JSON.stringify(await loadWaiting(user)))));
};

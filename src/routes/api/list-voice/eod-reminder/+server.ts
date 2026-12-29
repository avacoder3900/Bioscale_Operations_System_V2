/** GET /api/list-voice/eod-reminder → { show, day, weekday, message } — hub PRD 06 R46: on the roster, no end-of-day note for the previous working day. */
import { json } from '@sveltejs/kit';
import { eodReminder } from '$lib/server/voice-memos/waiting';
import { voiceResponse, voiceUser } from '$lib/server/voice-memos/http';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals }) => {
	const user = voiceUser(locals, 'kanban:read');
	if (user instanceof Response) return user;
	return voiceResponse(async () => json(await eodReminder(user)));
};

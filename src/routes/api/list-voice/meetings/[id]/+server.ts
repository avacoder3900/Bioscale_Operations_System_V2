/** GET /api/list-voice/meetings/[id] → { meeting, plans, looseTasks } — what the meeting page shows (hub PRD 14 C3). */
import { json } from '@sveltejs/kit';
import { voiceUser } from '$lib/server/voice-memos/http';
import { loadMeeting } from '$lib/server/voice-memos/meeting-service';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals, params }) => {
	const user = voiceUser(locals, 'kanban:read');
	if (user instanceof Response) return user;
	const out = await loadMeeting(params.id);
	if (!out) return json({ error: 'Meeting not found' }, { status: 404 });
	return json(JSON.parse(JSON.stringify(out)));
};

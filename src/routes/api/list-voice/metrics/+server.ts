/** GET /api/list-voice/metrics?week=YYYY-MM-DD → { week: { monday, sunday }, rows } (hub PRD 06 §6.9). */
import { json } from '@sveltejs/kit';
import { loadWeekMetrics } from '$lib/server/voice-memos/metrics';
import { voiceUser } from '$lib/server/voice-memos/http';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals, url }) => {
	const user = voiceUser(locals, 'kanban:read');
	if (user instanceof Response) return user;
	return json(JSON.parse(JSON.stringify(await loadWeekMetrics(url.searchParams.get('week')))));
};

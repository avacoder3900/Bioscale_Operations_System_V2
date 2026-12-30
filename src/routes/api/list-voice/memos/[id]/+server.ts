/** GET /api/list-voice/memos/[id] → { memo, items } — the full note (never `raw`) and the items it made. */
import { json } from '@sveltejs/kit';
import { loadMemoDetail } from '$lib/server/voice-memos/inbox';
import { voiceUser } from '$lib/server/voice-memos/http';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals, params }) => {
	const user = voiceUser(locals, 'kanban:read');
	if (user instanceof Response) return user;
	const out = await loadMemoDetail(params.id);
	if (!out) return json({ error: 'Voice note not found' }, { status: 404 });
	return json(JSON.parse(JSON.stringify(out)));
};

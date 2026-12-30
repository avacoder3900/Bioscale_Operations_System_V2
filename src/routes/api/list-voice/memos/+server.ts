/** GET /api/list-voice/memos?kind=&speaker=&week=&needs=person|retry|stale&limit= → { memos, items } (hub PRD 06 §7). */
import { json } from '@sveltejs/kit';
import { loadInbox } from '$lib/server/voice-memos/inbox';
import { voiceUser } from '$lib/server/voice-memos/http';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals, url }) => {
	const user = voiceUser(locals, 'kanban:read');
	if (user instanceof Response) return user;
	const p = url.searchParams;
	const out = await loadInbox({ kind: p.get('kind'), speaker: p.get('speaker'), week: p.get('week'), needs: p.get('needs'), limit: Number(p.get('limit')) || 50 });
	return json(JSON.parse(JSON.stringify(out)));
};

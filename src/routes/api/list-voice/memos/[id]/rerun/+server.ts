/** POST /api/list-voice/memos/[id]/rerun → { memo, effect }; 409 while it is running (hub PRD 06 R18, R24). */
import { json } from '@sveltejs/kit';
import { rerunMemo } from '$lib/server/voice-memos/effects';
import { loadMemoDetail } from '$lib/server/voice-memos/inbox';
import { voiceResponse, voiceUser } from '$lib/server/voice-memos/http';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ locals, params }) => {
	const user = voiceUser(locals, 'kanban:write');
	if (user instanceof Response) return user;
	return voiceResponse(async () => {
		const r = await rerunMemo(params.id, user);
		return json(JSON.parse(JSON.stringify({ memo: (await loadMemoDetail(params.id))?.memo ?? null, effect: r.effect })));
	});
};

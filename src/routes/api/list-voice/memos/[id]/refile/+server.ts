/** POST /api/list-voice/memos/[id]/refile { kind, speakerId? } → { memo, effect } (hub PRD 06 R37). */
import { json } from '@sveltejs/kit';
import { refileMemo } from '$lib/server/voice-memos/effects';
import { loadMemoDetail } from '$lib/server/voice-memos/inbox';
import { jsonBody, voiceResponse, voiceUser } from '$lib/server/voice-memos/http';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, locals, params }) => {
	const user = voiceUser(locals, 'kanban:write');
	if (user instanceof Response) return user;
	const body = await jsonBody(request);
	return voiceResponse(async () => {
		const r = await refileMemo(params.id, { kind: body.kind, speakerId: body.speakerId }, user);
		return json(JSON.parse(JSON.stringify({ memo: (await loadMemoDetail(params.id))?.memo ?? null, effect: r.effect })));
	});
};

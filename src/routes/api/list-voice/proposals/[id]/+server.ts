/**
 * POST /api/list-voice/proposals/[id] { decisions: [{ index, decision: 'confirm' | 'reject' }] } → { results }
 * [id] is the KanbanMemo that holds the plan (PRD: [kanbanMemoId]); a voice memo id is followed to its plan.
 * `index` is the operation's place in that memo's results. Each operation is checked on its own: the speaker,
 * the item's owner or an admin may decide it (hub PRD 06 R34). 403 only when every decision was refused.
 */
import { json } from '@sveltejs/kit';
import { decideProposals } from '$lib/server/voice-memos/effects';
import { jsonBody, voiceResponse, voiceUser } from '$lib/server/voice-memos/http';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, locals, params }) => {
	const user = voiceUser(locals, 'kanban:read');
	if (user instanceof Response) return user;
	const body = await jsonBody(request);
	return voiceResponse(async () => {
		const out = await decideProposals(params.id, Array.isArray(body.decisions) ? body.decisions : [], user);
		const forbidden = out.results.length > 0 && out.results.every((r) => r.error === 'Forbidden');
		return json(JSON.parse(JSON.stringify(out)), { status: forbidden ? 403 : 200 });
	});
};

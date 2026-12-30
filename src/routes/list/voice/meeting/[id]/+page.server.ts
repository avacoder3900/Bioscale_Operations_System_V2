/**
 * /list/voice/meeting/[id] — hub PRD 14 C3: one meeting and its parts. Plans (drafts and finalized),
 * loose tasks, decisions, open questions and the transcript. Re-run goes through /api/list-voice/meetings.
 */
import { error, redirect } from '@sveltejs/kit';
import { requirePermission, hasPermission, isAdmin } from '$lib/server/permissions';
import { hasLlmKey } from '$lib/server/voice-memos/llm';
import { loadMeeting } from '$lib/server/voice-memos/meeting-service';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, params }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'kanban:read');
	const out = await loadMeeting(params.id);
	if (!out) error(404, 'Meeting not found.');
	return JSON.parse(
		JSON.stringify({
			...out,
			canWrite: hasPermission(locals.user, 'kanban:write') || isAdmin(locals.user),
			llmReady: hasLlmKey()
		})
	);
};

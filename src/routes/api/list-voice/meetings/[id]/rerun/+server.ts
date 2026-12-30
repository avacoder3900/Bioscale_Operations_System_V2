/**
 * POST /api/list-voice/meetings/[id]/rerun → { effect, working }
 * Hub PRD 14 C2: parse the meeting again. Drafts that are still drafts are replaced; a finalized plan is
 * never touched. 409 while it is running.
 */
import { json } from '@sveltejs/kit';
import { runAfterResponse } from '$lib/server/after-response';
import { voiceResponse, voiceUser } from '$lib/server/voice-memos/http';
import { queueMeetingRerun, runMeetingEffect } from '$lib/server/voice-memos/meeting-service';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ locals, params }) => {
	const user = voiceUser(locals, 'kanban:write');
	if (user instanceof Response) return user;
	return voiceResponse(async () => {
		await queueMeetingRerun(params.id, user);
		const { effect, pending } = await runMeetingEffect(params.id);
		if (pending) runAfterResponse(pending);
		return json({ effect, working: !!pending });
	});
};

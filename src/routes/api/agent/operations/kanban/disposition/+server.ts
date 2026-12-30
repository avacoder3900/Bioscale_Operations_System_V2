import { json } from '@sveltejs/kit';
import { requireAgentApiKey } from '$lib/server/api-auth';
import { connectDB } from '$lib/server/db';
import { disposeTask, resolveListActor, toolFailure } from '$lib/server/kanban/list-tools';
import type { RequestHandler } from './$types';

/** kanban_disposition (hub PRD 05 §6.3): decline → dropped; icebox and thaw → holding. */
export const POST: RequestHandler = async ({ request }) => {
	requireAgentApiKey(request);
	await connectDB();
	const body = await request.json().catch(() => null);
	if (!body?.taskId) return json({ success: false, error: 'taskId is required' }, { status: 400 });
	try {
		const actor = await resolveListActor(body.actor);
		return json({ success: true, data: await disposeTask(body.taskId, body.action, actor, body.reason) });
	} catch (e) {
		const fail = toolFailure(e);
		if (fail) return json(fail.body, { status: fail.status });
		throw e;
	}
};

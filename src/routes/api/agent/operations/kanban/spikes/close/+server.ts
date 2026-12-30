import { json } from '@sveltejs/kit';
import { requireAgentApiKey } from '$lib/server/api-auth';
import { connectDB } from '$lib/server/db';
import { closeSpikeItem, resolveListActor, toolFailure } from '$lib/server/kanban/list-tools';
import type { RequestHandler } from './$types';

/**
 * kanban_close_spike (hub PRD 05 §6.3): store `spike.outcome` ("still unknown"
 * is valid), set the item done through the list service, and file anything
 * learned as new holding items.
 */
export const POST: RequestHandler = async ({ request }) => {
	requireAgentApiKey(request);
	await connectDB();
	const body = await request.json().catch(() => null);
	if (!body?.taskId) return json({ success: false, error: 'taskId is required' }, { status: 400 });
	try {
		const actor = await resolveListActor(body.actor);
		return json({ success: true, data: await closeSpikeItem(body.taskId, body.outcome, actor, body.spawnOptions) });
	} catch (e) {
		const fail = toolFailure(e);
		if (fail) return json(fail.body, { status: fail.status });
		throw e;
	}
};

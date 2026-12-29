import { json } from '@sveltejs/kit';
import { requireAgentApiKey } from '$lib/server/api-auth';
import { connectDB } from '$lib/server/db';
import { reorderPersonList, resolveListActor, toolFailure } from '$lib/server/kanban/list-tools';
import type { RequestHandler } from './$types';

/**
 * kanban_reorder_queue (hub PRD 05 §6.3): re-order one person's list.
 * Body `{ username, orderedTaskIds, actor }`. The old `scope` ('ready' |
 * 'tier1') is answered with 400: those queues no longer exist.
 */
export const POST: RequestHandler = async ({ request }) => {
	requireAgentApiKey(request);
	await connectDB();
	const body = await request.json().catch(() => null);
	if (!body || typeof body !== 'object') return json({ success: false, error: 'A JSON body is required' }, { status: 400 });
	try {
		const actor = await resolveListActor(body.actor);
		return json({ success: true, data: await reorderPersonList(body, actor) });
	} catch (e) {
		const fail = toolFailure(e);
		if (fail) return json(fail.body, { status: fail.status });
		throw e;
	}
};

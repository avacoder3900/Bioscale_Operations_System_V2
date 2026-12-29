import { json } from '@sveltejs/kit';
import { connectDB } from '$lib/server/db';
import { requireAgentApiKey } from '$lib/server/api-auth';
import { updateTask, resolveListActor, toolFailure } from '$lib/server/kanban/list-tools';
import type { RequestHandler } from './$types';

/**
 * Change one list item (kanban_update_task). Hub PRD 05 §6.3: owner, status and
 * fields go through the list service (assignItem, setItemStatus, updateItem).
 * `status` takes a list status or a legacy board status; the legacy name is
 * mapped and `data.listStatus` says where the item ended up. No move is refused.
 */
export const PATCH: RequestHandler = async ({ request, params }) => {
	requireAgentApiKey(request);
	await connectDB();
	const body = await request.json().catch(() => null);
	if (!body || typeof body !== 'object') return json({ success: false, error: 'A JSON body is required' }, { status: 400 });
	try {
		const actor = await resolveListActor(body.actor);
		return json({ success: true, data: await updateTask(params.id, body, actor) });
	} catch (e) {
		const fail = toolFailure(e);
		if (fail) return json(fail.body, { status: fail.status });
		throw e;
	}
};

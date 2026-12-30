import { json } from '@sveltejs/kit';
import { connectDB } from '$lib/server/db';
import { requireAgentApiKey } from '$lib/server/api-auth';
import { captureItem, resolveListActor, toolFailure } from '$lib/server/kanban/list-tools';
import type { RequestHandler } from './$types';

/**
 * Create one list item (kanban_capture). Hub PRD 05 §6.3: an owner (`assignee`
 * username or `assignedTo` id) puts it on that person's list; none puts it in
 * holding. Only a title is required. `landing`, `position`, `sizeClass`,
 * `classOfService` and the estimate fields are accepted and named in
 * `data.ignored`. Echoes the stored item with its list status.
 */
export const POST: RequestHandler = async ({ request }) => {
	requireAgentApiKey(request);
	await connectDB();
	const body = await request.json().catch(() => null);
	if (!body || typeof body !== 'object') return json({ success: false, error: 'A JSON body is required' }, { status: 400 });
	try {
		const actor = await resolveListActor(body.actor);
		return json({ success: true, data: await captureItem(body, actor) }, { status: 201 });
	} catch (e) {
		const fail = toolFailure(e);
		if (fail) return json(fail.body, { status: fail.status });
		throw e;
	}
};

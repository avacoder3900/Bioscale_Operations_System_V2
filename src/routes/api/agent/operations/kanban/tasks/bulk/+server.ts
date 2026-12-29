import { json } from '@sveltejs/kit';
import { connectDB } from '$lib/server/db';
import { requireAgentApiKey } from '$lib/server/api-auth';
import { captureBulk, resolveListActor, toolFailure } from '$lib/server/kanban/list-tools';
import type { RequestHandler } from './$types';

/**
 * Create many list items (kanban_capture_bulk), 1–50. PER-ITEM RESULTS, not a
 * transaction: each item is created on its own through the list service, in
 * input order; a bad item is rejected alone and the rest still land.
 */
export const POST: RequestHandler = async ({ request }) => {
	requireAgentApiKey(request);
	await connectDB();
	const body = await request.json().catch(() => null);
	try {
		const actor = await resolveListActor(body?.actor);
		const data = await captureBulk(body?.items, actor);
		const ok = data.summary.created > 0;
		return json({ success: ok, data }, { status: ok ? 201 : 400 });
	} catch (e) {
		const fail = toolFailure(e);
		if (fail) return json(fail.body, { status: fail.status });
		throw e;
	}
};

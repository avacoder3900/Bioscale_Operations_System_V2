import { json } from '@sveltejs/kit';
import { requireAgentApiKey } from '$lib/server/api-auth';
import { connectDB } from '$lib/server/db';
import { teamSnapshot, toolFailure } from '$lib/server/kanban/list-tools';
import type { RequestHandler } from './$types';

/**
 * The team view for agents (kanban_board_snapshot, hub PRD 05 §6.3):
 * `people[]` — each person's open items by list status, in list order — and
 * `holding`. `columns` (the old board shape, keyed by legacy status) is still
 * returned for one release. Query params, all optional:
 *   statuses=doing,waiting    filter `columns` (list or legacy status names)
 *   tag=Filling Line          only items carrying this tag (case-insensitive)
 *   includeActivity=true      add the last five activity entries per column task
 */
export const GET: RequestHandler = async ({ request, url }) => {
	requireAgentApiKey(request);
	await connectDB();
	const statuses = url.searchParams.get('statuses');
	try {
		const data = await teamSnapshot({
			statuses: statuses ? statuses.split(',').map((s) => s.trim()).filter(Boolean) : null,
			tag: url.searchParams.get('tag'),
			includeActivity: url.searchParams.get('includeActivity') === 'true'
		});
		return json({ success: true, data });
	} catch (e) {
		const fail = toolFailure(e);
		if (fail) return json(fail.body, { status: fail.status });
		throw e;
	}
};

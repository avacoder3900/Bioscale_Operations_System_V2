import { json } from '@sveltejs/kit';
import { requireAgentApiKey } from '$lib/server/api-auth';
import { connectDB } from '$lib/server/db';
import { goalsList, toolFailure } from '$lib/server/kanban/list-tools';
import type { RequestHandler } from './$types';

/**
 * The goals for agents (goals_list, hub PRD 22 R19). Read only: there is no
 * agent route that creates, ranks, checks or closes a goal. Query params, both
 * optional: horizon=now|next|later, status=open|closed|dropped|all (default open).
 */
export const GET: RequestHandler = async ({ request, url }) => {
	requireAgentApiKey(request);
	await connectDB();
	try {
		return json({ success: true, data: await goalsList({ horizon: url.searchParams.get('horizon'), status: url.searchParams.get('status') }) });
	} catch (e) {
		const fail = toolFailure(e);
		if (fail) return json(fail.body, { status: fail.status });
		throw e;
	}
};

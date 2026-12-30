/** GET /api/list/rank/runs?day=YYYY-MM-DD → { runs, totalCostUsd, capUsd } — managers only (hub PRD 13 §7). */
import { json } from '@sveltejs/kit';
import { isListManager, listActor, listResponse } from '$lib/server/list/http';
import { rankBudget, rankRuns } from '$lib/server/list/ranking';
import { isValidKey, todayKey } from '$lib/server/cleaning/recurrence';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ url, locals }) => {
	const actor = listActor(locals, 'kanban:read');
	if (actor instanceof Response) return actor;
	if (!isListManager(locals.user)) return json({ error: 'Only a manager can see ranking runs.', code: 'FORBIDDEN' }, { status: 403 });
	const day = url.searchParams.get('day') || todayKey();
	if (!isValidKey(day)) return json({ error: 'day must be YYYY-MM-DD.' }, { status: 400 });
	return listResponse(async () => {
		const [{ runs, totalCostUsd }, budget] = await Promise.all([rankRuns(day), rankBudget(day)]);
		return json({ runs, totalCostUsd, capUsd: budget.capUsd });
	});
};

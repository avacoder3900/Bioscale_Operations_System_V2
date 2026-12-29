/**
 * POST /api/list/rank  { userId: 'me' | id }  → { items, order, run: { mode, costUsd, itemCount } }
 * POST /api/list/rank  { all: true }          → { people, items, mode, costUsd, skipped }
 * Ranking my own list needs kanban:write; another person's list or everyone needs list:manage (hub PRD 13 §7).
 */
import { json } from '@sveltejs/kit';
import { isListManager, listActor, listBody } from '$lib/server/list/http';
import { loadPersonList, orderOf } from '$lib/server/list/service';
import { RANK_FAILED_MESSAGE, RankError, rankEveryone, rankPersonList } from '$lib/server/list/ranking';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, locals }) => {
	const actor = listActor(locals, 'kanban:write');
	if (actor instanceof Response) return actor;
	const body = await listBody(request);
	if (body instanceof Response) return body;
	const manager = isListManager(locals.user);
	try {
		if (body.all === true) {
			if (!manager) throw new RankError('FORBIDDEN', 'Only a manager can rank every list.');
			return json(await rankEveryone({ trigger: 'manual', by: actor.username }));
		}
		const who = typeof body.userId === 'string' && body.userId ? body.userId : 'me';
		const userId = who === 'me' ? actor._id : who;
		if (userId !== actor._id && !manager) throw new RankError('FORBIDDEN', "Only a manager can rank another person's list.");
		const result = await rankPersonList(userId, { trigger: 'manual', by: actor.username });
		const items = result?.items ?? (await loadPersonList(userId));
		return json({
			items,
			order: orderOf(items),
			run: result ? { mode: result.run.mode, costUsd: result.run.costUsd, itemCount: result.run.itemCount } : { mode: 'rule', costUsd: 0, itemCount: 0 }
		});
	} catch (e) {
		if (e instanceof RankError && e.code !== 'FAILED') return json({ error: e.message, code: e.code }, { status: e.status });
		console.error('[list-rank] request failed', e instanceof Error ? e.message : e);
		return json({ error: RANK_FAILED_MESSAGE, code: 'FAILED' }, { status: 500 });
	}
};

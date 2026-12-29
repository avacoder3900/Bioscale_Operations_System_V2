/**
 * GET /api/list?user=<id|me>[&done=1]      → { items, user, order, pairing, suggested }   one person's open items (+ done today)
 * GET /api/list?holding=1[&before=<ISO>]   → { items, nextBefore }
 * GET /api/list?team=1[&items=1]           → { team }
 */
import { json } from '@sveltejs/kit';
import { findPerson, loadHoldingPage, loadPersonList, loadTeam, orderOf } from '$lib/server/list/service';
import { closeTriageIfClear, computePairing } from '$lib/server/list/pairing';
import { listActor, listResponse } from '$lib/server/list/http';
import { suggestOrder } from '$lib/server/list/rank-logic';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ url, locals }) => {
	const actor = listActor(locals, 'kanban:read');
	if (actor instanceof Response) return actor;
	const q = url.searchParams;
	return listResponse(async () => {
		if (q.get('holding') === '1') {
			await closeTriageIfClear().catch((e) => console.error('[list] triage close failed', e)); // PRD 13 R29
			return json(await loadHoldingPage({ before: q.get('before') }));
		}
		if (q.get('team') === '1') {
			const team = await loadTeam();
			return json({ team: q.get('items') === '1' ? team : team.map(({ items: _items, ...row }) => row) });
		}
		const who = q.get('user') || 'me';
		const user = who === 'me' ? { _id: actor._id, username: actor.username } : await findPerson(who);
		if (!user) return json({ error: 'Person not found.' }, { status: 404 });
		const items = await loadPersonList(user._id, { includeDoneToday: q.get('done') === '1' });
		// PRD 13 §7: how the list is ordered and the pairing nudge.
		const order = orderOf(items);
		// PRD 14 E1 (additive): the order the page shows, with agent + hands-on pairs. `items` stays in list order.
		const suggested = suggestOrder(items, { keepOrder: order === 'hand' });
		return json({
			items,
			user: { _id: user._id, username: user.username },
			order,
			pairing: computePairing(items),
			suggested: { order: suggested.items.map((i) => i.id), pairs: suggested.pairs }
		});
	});
};

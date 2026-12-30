/** Someone else's list: the same view as my list, with Take on each item. */
import { redirect } from '@sveltejs/kit';
import { requirePermission, hasPermission, isAdmin } from '$lib/server/permissions';
import { findPerson, listPeople, loadPersonList, orderOf } from '$lib/server/list/service';
import { computePairing } from '$lib/server/list/pairing';
import { suggestOrder } from '$lib/server/list/rank-logic';
import { getDayActivity } from '$lib/server/list/activity';
import { isListManager } from '$lib/server/list/http';
import { dateKey } from '$lib/server/cleaning/recurrence';
import { allowedWorkAreas } from '$lib/server/hub/work-areas';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, params }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'kanban:read');
	const meId = String(locals.user._id);
	if (params.userId === meId) redirect(302, '/list');
	const person = await findPerson(params.userId);
	const [items, people] = person
		? await Promise.all([loadPersonList(person._id, { includeDoneToday: true }), listPeople()])
		: [[], []];
	const order = orderOf(items);
	const suggested = suggestOrder(items, { keepOrder: order === 'hand' });
	const activity = person
		? await getDayActivity(person._id).catch((err) => {
				console.error('[list] day activity unavailable', err);
				return null;
			})
		: null;
	return JSON.parse(
		JSON.stringify({
			person,
			// PRD 14 E1: agent work bracketed with hands-on work that fits inside it. Nothing moves on a hand-ordered day.
			items: suggested.items,
			pairs: suggested.pairs,
			// PRD 14 E3: "Today in BIMS: …" from the audit log; null when there is nothing.
			activityLine: activity?.text ?? null,
			order,
			pairing: computePairing(items),
			isManager: isListManager(locals.user),
			allowedWorkAreas: allowedWorkAreas(locals.user),
			today: dateKey(new Date()),
			people,
			me: { id: meId, username: locals.user.username },
			canWrite: hasPermission(locals.user, 'kanban:write') || isAdmin(locals.user)
		})
	);
};

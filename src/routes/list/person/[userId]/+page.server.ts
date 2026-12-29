/** Someone else's list: the same view as my list, with Take on each item. */
import { redirect } from '@sveltejs/kit';
import { requirePermission, hasPermission, isAdmin } from '$lib/server/permissions';
import { findPerson, listPeople, loadPersonList, orderOf } from '$lib/server/list/service';
import { computePairing } from '$lib/server/list/pairing';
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
	return JSON.parse(
		JSON.stringify({
			person,
			items,
			order: orderOf(items),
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

/** My list: the signed-in person's open items and what they finished today. Writes go through /api/list. */
import { redirect } from '@sveltejs/kit';
import { requirePermission, hasPermission, isAdmin } from '$lib/server/permissions';
import { countHolding, listPeople, loadPersonList, orderOf } from '$lib/server/list/service';
import { computePairing } from '$lib/server/list/pairing';
import { isListManager } from '$lib/server/list/http';
import { dateKey } from '$lib/server/cleaning/recurrence';
import { allowedWorkAreas } from '$lib/server/hub/work-areas';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'kanban:read');
	const meId = String(locals.user._id);
	const [items, people, holdingCount] = await Promise.all([
		loadPersonList(meId, { includeDoneToday: true }),
		listPeople(),
		countHolding()
	]);
	return JSON.parse(
		JSON.stringify({
			items,
			order: orderOf(items),
			pairing: computePairing(items),
			isManager: isListManager(locals.user),
			allowedWorkAreas: allowedWorkAreas(locals.user),
			canSpawn: hasPermission(locals.user, 'agent:run') || isAdmin(locals.user),
			people,
			holdingCount,
			today: dateKey(new Date()),
			me: { id: meId, username: locals.user.username },
			canWrite: hasPermission(locals.user, 'kanban:write') || isAdmin(locals.user)
		})
	);
};

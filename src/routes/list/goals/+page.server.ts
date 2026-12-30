/** Goals (hub PRD 24 §3): open goals by distance and rank, each person's load against the soft caps, and the loose work counts. Writes go through /api/list/goals. */
import { redirect } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { isListManager } from '$lib/server/list/http';
import { listPeople } from '$lib/server/list/service';
import { goalCaps, listGoals, looseCounts, peopleLoad } from '$lib/server/goals/service';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'kanban:read');
	const showClosed = url.searchParams.get('closed') === '1';
	const [goals, all, loose, caps, loads, people] = await Promise.all([
		listGoals({ status: 'open' }),
		showClosed ? listGoals({ status: 'all' }) : null,
		looseCounts(),
		goalCaps(),
		peopleLoad(),
		listPeople()
	]);
	return JSON.parse(
		JSON.stringify({
			goals,
			// Closed and dropped goals, newest first (the service's order).
			closed: all ? all.filter((g) => g.status !== 'open') : null,
			loose,
			caps,
			loads: loads.map(({ nowLoad, activeGoals, ...user }) => ({ user, now: nowLoad, goals: activeGoals })),
			people,
			isManager: isListManager(locals.user),
			me: { id: String(locals.user._id), username: locals.user.username }
		})
	);
};

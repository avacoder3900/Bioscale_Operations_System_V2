/** Team: one card per person with counts, their oldest item and every open item in their list order. */
import { redirect } from '@sveltejs/kit';
import { requirePermission, hasPermission, isAdmin } from '$lib/server/permissions';
import { countHolding, loadTeam } from '$lib/server/list/service';
import { isListManager } from '$lib/server/list/http';
import { rankBudget } from '$lib/server/list/ranking';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'kanban:read');
	const isManager = isListManager(locals.user);
	const [team, holdingCount, budget] = await Promise.all([loadTeam(), countHolding(), isManager ? rankBudget() : null]);
	return JSON.parse(
		JSON.stringify({
			// Every open item, in the person's own list order; only the fields a compact row shows.
			team: team.map((row) => ({
				...row,
				items: row.items.map((i) => ({
					id: i.id,
					trackingNumber: i.trackingNumber,
					title: i.title,
					listStatus: i.listStatus,
					daysOnList: i.daysOnList,
					waitingOn: i.waitingOn,
					managerPinned: i.managerPinned,
					needs: i.needs,
					needsText: i.needsText
				}))
			})),
			holdingCount,
			// PRD 14 A2: open items on anyone's list that the task standard flags.
			needsDetailCount: team.reduce((n, row) => n + row.items.filter((i) => i.needs.length).length, 0),
			isManager,
			canWrite: hasPermission(locals.user, 'kanban:write') || isAdmin(locals.user),
			rankCost: budget ? { spentUsd: budget.spentUsd, capUsd: budget.capUsd } : null,
			me: { id: String(locals.user._id), username: locals.user.username }
		})
	);
};

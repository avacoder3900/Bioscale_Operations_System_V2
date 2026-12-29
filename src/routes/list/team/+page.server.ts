/** Team: one card per person with counts, their oldest item and their top three. */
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
			team: team.map((row) => ({ ...row, items: row.items.slice(0, 3) })),
			holdingCount,
			isManager,
			canWrite: hasPermission(locals.user, 'kanban:write') || isAdmin(locals.user),
			rankCost: budget ? { spentUsd: budget.spentUsd, capUsd: budget.capUsd } : null,
			me: { id: String(locals.user._id), username: locals.user.username }
		})
	);
};

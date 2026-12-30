/** Team: one card per person with counts, their oldest item and every open item in their list order. */
import { redirect } from '@sveltejs/kit';
import { requirePermission, hasPermission, isAdmin } from '$lib/server/permissions';
import { countHolding, loadTeam } from '$lib/server/list/service';
import { isListManager } from '$lib/server/list/http';
import { rankBudget } from '$lib/server/list/ranking';
import { goalCaps, listGoals } from '$lib/server/goals/service';
import { activeGoalIds, nowLoad } from '$lib/server/goals/logic';
import type { GoalRef } from '$lib/shared/goals';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'kanban:read');
	const isManager = isListManager(locals.user);
	const [team, holdingCount, budget, goals, caps] = await Promise.all([loadTeam(), countHolding(), isManager ? rankBudget() : null, listGoals({ status: 'open' }), goalCaps()]);
	const nowGoals = goals.filter((g) => g.horizon === 'now').map((g) => ({ id: g.id, ownerId: g.owner?._id ?? null }));
	const rank = new Map(goals.map((g, i) => [g.id, i]));
	/** The goals a person's open items serve, in goal order. */
	const goalsOf = (items: { goal: GoalRef | null }[]): GoalRef[] => {
		const seen = new Map<string, GoalRef>();
		for (const i of items) if (i.goal && !seen.has(i.goal.id)) seen.set(i.goal.id, i.goal);
		return [...seen.values()].sort((a, b) => (rank.get(a.id) ?? goals.length) - (rank.get(b.id) ?? goals.length));
	};
	return JSON.parse(
		JSON.stringify({
			// Every open item, in the person's own list order; only the fields a compact row shows.
			team: team.map((row) => ({
				...row,
				// PRD 24 R24: the load line and goal chips.
				load: { now: nowLoad(row.items), goals: activeGoalIds(row.user._id, nowGoals, row.items.map((i) => i.goal?.id)).length },
				goals: goalsOf(row.items),
				items: row.items.map((i) => ({
					id: i.id,
					trackingNumber: i.trackingNumber,
					title: i.title,
					listStatus: i.listStatus,
					daysOnList: i.daysOnList,
					waitingOn: i.waitingOn,
					managerPinned: i.managerPinned,
					needs: i.needs,
					needsText: i.needsText,
					goalNumber: i.goal?.number ?? null
				}))
			})),
			holdingCount,
			caps,
			// PRD 14 A2: open items on anyone's list that the task standard flags.
			needsDetailCount: team.reduce((n, row) => n + row.items.filter((i) => i.needs.length).length, 0),
			isManager,
			canWrite: hasPermission(locals.user, 'kanban:write') || isAdmin(locals.user),
			rankCost: budget ? { spentUsd: budget.spentUsd, capUsd: budget.capUsd } : null,
			me: { id: String(locals.user._id), username: locals.user.username }
		})
	);
};

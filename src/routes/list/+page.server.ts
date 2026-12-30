/** My list: the signed-in person's open items and what they finished today. Writes go through /api/list. */
import { redirect } from '@sveltejs/kit';
import { requirePermission, hasPermission, isAdmin } from '$lib/server/permissions';
import { countHolding, listPeople, loadPersonList, orderOf } from '$lib/server/list/service';
import { computePairing } from '$lib/server/list/pairing';
import { suggestOrder } from '$lib/server/list/rank-logic';
import { getDayActivity } from '$lib/server/list/activity';
import { isListManager } from '$lib/server/list/http';
import { dateKey } from '$lib/server/cleaning/recurrence';
import { allowedWorkAreas } from '$lib/server/hub/work-areas';
import { goalCaps, listGoals } from '$lib/server/goals/service';
import { activeGoalIds, nowLoad } from '$lib/server/goals/logic';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'kanban:read');
	const meId = String(locals.user._id);
	const [items, people, holdingCount, goals, caps] = await Promise.all([
		loadPersonList(meId, { includeDoneToday: true }),
		listPeople(),
		countHolding(),
		listGoals({ status: 'open' }),
		goalCaps()
	]);
	const open = items.filter((i) => i.listStatus === 'on_list' || i.listStatus === 'doing' || i.listStatus === 'waiting');
	const nowGoals = goals.filter((g) => g.horizon === 'now').map((g) => ({ id: g.id, ownerId: g.owner?._id ?? null }));
	const under = new Set(open.map((i) => i.goal?.id).filter(Boolean));
	const order = orderOf(items);
	const suggested = suggestOrder(items, { keepOrder: order === 'hand' });
	const activity = await getDayActivity(meId).catch((err) => {
		console.error('[list] day activity unavailable', err);
		return null;
	});
	return JSON.parse(
		JSON.stringify({
			// PRD 14 E1: agent work bracketed with hands-on work that fits inside it. Nothing moves on a hand-ordered day.
			items: suggested.items,
			pairs: suggested.pairs,
			// PRD 14 E3: "Today in BIMS: …" from the audit log; null when there is nothing.
			activityLine: activity?.text ?? null,
			order,
			pairing: computePairing(items),
			isManager: isListManager(locals.user),
			allowedWorkAreas: allowedWorkAreas(locals.user),
			canSpawn: hasPermission(locals.user, 'agent:run') || isAdmin(locals.user),
			people,
			holdingCount,
			// PRD 24 R20, R21, R23: goal order for the headings, the load line, and the goals a new item of mine may go under.
			goalOrder: goals.map((g) => g.id),
			caps,
			load: { now: nowLoad(open), goals: activeGoalIds(meId, nowGoals, open.map((i) => i.goal?.id)).length },
			myGoals: goals.filter((g) => g.owner?._id === meId || under.has(g.id)).map((g) => ({ id: g.id, number: g.number, title: g.title, horizon: g.horizon })),
			today: dateKey(new Date()),
			me: { id: meId, username: locals.user.username },
			canWrite: hasPermission(locals.user, 'kanban:write') || isAdmin(locals.user)
		})
	);
};

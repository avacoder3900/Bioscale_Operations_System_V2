/** Loose work (hub PRD 24 §5): holding tasks with no goal, by distance (?tab=next|later|flagged), newest first. Tasks queued under goals live on the goals screen. */
import { redirect } from '@sveltejs/kit';
import { requirePermission, hasPermission, isAdmin } from '$lib/server/permissions';
import { listPeople } from '$lib/server/list/service';
import { closeTriageIfClear } from '$lib/server/list/pairing';
import { isListManager } from '$lib/server/list/http';
import { allowedWorkAreas } from '$lib/server/hub/work-areas';
import { listGoals } from '$lib/server/goals/service';
import { LOOSE_TABS, loadAllHolding, splitHolding, type LooseTab } from '../loose-work.server';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'kanban:read');
	// PRD 13 R29: with holding empty, open triage items are done.
	const triage = await closeTriageIfClear().catch(() => ({ closed: 0, ownerIds: [] as string[] }));
	// PRD 14 A2: ?needs=1 shows only the items the task standard flags.
	const needsOnly = url.searchParams.get('needs') === '1';
	const asked = url.searchParams.get('tab') as LooseTab | null;
	const [holding, people, goals] = await Promise.all([loadAllHolding(), listPeople(), listGoals({ status: 'open' })]);
	const split = splitHolding(holding);
	// With no tab asked for: Next when it has anything, else Later.
	const tab: LooseTab = asked && LOOSE_TABS.includes(asked) ? asked : split.next.length ? 'next' : 'later';
	const inTab = split[tab];
	const meId = String(locals.user._id);
	const isManager = isListManager(locals.user);
	return JSON.parse(
		JSON.stringify({
			items: needsOnly ? inTab.filter((i) => i.needs.length > 0) : inTab,
			tab,
			counts: { next: split.next.length, later: split.later.length, flagged: split.flagged.length },
			queuedCount: split.queued.length,
			total: inTab.length,
			needsOnly,
			needsDetailCount: inTab.filter((i) => i.needs.length > 0).length,
			// "Attach To Goal": any open goal for management, their own goals for a goal's owner (PRD 22 R11).
			goals: goals.filter((g) => isManager || g.owner?._id === meId).map((g) => ({ id: g.id, number: g.number, title: g.title, horizon: g.horizon })),
			isManager,
			allowedWorkAreas: allowedWorkAreas(locals.user),
			triageClosed: triage.ownerIds.includes(meId),
			people,
			me: { id: meId, username: locals.user.username },
			canWrite: hasPermission(locals.user, 'kanban:write') || isAdmin(locals.user)
		})
	);
};

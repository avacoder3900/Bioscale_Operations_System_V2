/** One item in full (hub PRD 05 R10): fields, final output, deliverables, links, comments, sessions, activity. Writes go through /api/list. */
import { redirect } from '@sveltejs/kit';
import { requirePermission, hasPermission, isAdmin } from '$lib/server/permissions';
import { loadItemDetail } from '$lib/server/list/detail';
import { ListError, listPeople } from '$lib/server/list/service';
import { isListManager } from '$lib/server/list/http';
import { allowedWorkAreas } from '$lib/server/hub/work-areas';
import { MISSING_KINDS } from '$lib/server/list/task-standard';
import { taskTrail } from '$lib/server/hub/session-notes';
import { listGoals } from '$lib/server/goals/service';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, params, url }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'kanban:read');
	const [detail, people, trail, goals] = await Promise.all([
		loadItemDetail(params.id).catch((e) => {
			if (e instanceof ListError && e.code === 'NOT_FOUND') return null;
			throw e;
		}),
		listPeople(),
		// Hub PRD 17 R15: handoffs and session notes together, oldest first. Read only.
		taskTrail(params.id).catch(() => []),
		// Hub PRD 24 R25: open goals, for the Goal line's picker.
		listGoals({ status: 'open' }).catch(() => [])
	]);
	const meId = String(locals.user._id);
	const manager = isListManager(locals.user);
	// Management may put the item under any open goal; a goal's owner under their own goals (PRD 22 R11).
	const goalChoices = goals.filter((g) => manager || g.owner?._id === meId).map((g) => ({ id: g.id, number: g.number, title: g.title, horizon: g.horizon }));
	const itemGoalId = detail?.item?.goal?.id ?? null;
	return JSON.parse(
		JSON.stringify({
			detail,
			trail,
			// PRD 14 A2: the missing part a needs-detail chip sent the person here to fill.
			fix: ((f) => (f && (MISSING_KINDS as readonly string[]).includes(f) ? f : null))(url.searchParams.get('fix')),
			people,
			goalChoices,
			canSetGoal: manager || (itemGoalId ? goalChoices.some((g) => g.id === itemGoalId) : goalChoices.length > 0),
			isManager: isListManager(locals.user),
			allowedWorkAreas: allowedWorkAreas(locals.user),
			canSpawn: hasPermission(locals.user, 'agent:run') || isAdmin(locals.user),
			me: { id: String(locals.user._id), username: locals.user.username },
			canWrite: hasPermission(locals.user, 'kanban:write') || isAdmin(locals.user)
		})
	);
};

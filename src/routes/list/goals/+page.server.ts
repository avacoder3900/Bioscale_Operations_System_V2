/** Goals (hub PRD 24 §3): open goals by distance and rank, each person's load against the soft caps, and the loose work counts. Writes go through /api/list/goals. */
import { redirect } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { isListManager } from '$lib/server/list/http';
import { listPeople } from '$lib/server/list/service';
import { goalCaps, listGoals, looseCounts, peopleLoad } from '$lib/server/goals/service';
import { connectDB, KanbanTask } from '$lib/server/db';
import { GOAL_OUTPUT_MAX, GOAL_TITLE_MAX } from '$lib/shared/goals';
import type { PageServerLoad } from './$types';

const PREFILL_TASKS_MAX = 100;

/**
 * `?new=1&title=&output=&tasks=a,b` (the morning review's "suggest a goal" link): New Goal opened and filled in.
 * The values are untrusted text: cut to the contract's lengths, and only task ids that exist are kept.
 */
async function readPrefill(q: URLSearchParams) {
	if (q.get('new') !== '1') return null;
	const ids = [...new Set((q.get('tasks') ?? '').split(',').map((s) => s.trim()).filter((s) => s && s.length <= 64))].slice(0, PREFILL_TASKS_MAX);
	let tasks: { id: string; trackingNumber: string | null; title: string }[] = [];
	if (ids.length) {
		await connectDB();
		const found = (await KanbanTask.find({ _id: { $in: ids }, archived: { $ne: true } }).select('_id trackingNumber title').lean()) as any[];
		const byId = new Map(found.map((t) => [String(t._id), t]));
		tasks = ids.filter((id) => byId.has(id)).map((id) => ({ id, trackingNumber: byId.get(id).trackingNumber ?? null, title: String(byId.get(id).title ?? '') }));
	}
	return { title: (q.get('title') ?? '').trim().slice(0, GOAL_TITLE_MAX), output: (q.get('output') ?? '').trim().slice(0, GOAL_OUTPUT_MAX), tasks };
}

export const load: PageServerLoad = async ({ locals, url }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'kanban:read');
	const showClosed = url.searchParams.get('closed') === '1';
	const isManager = isListManager(locals.user);
	const [goals, all, loose, caps, loads, people, prefill] = await Promise.all([
		listGoals({ status: 'open' }),
		showClosed ? listGoals({ status: 'all' }) : null,
		looseCounts(),
		goalCaps(),
		peopleLoad(),
		listPeople(),
		// New Goal is management's; anyone else just sees the goals.
		isManager ? readPrefill(url.searchParams) : null
	]);
	return JSON.parse(
		JSON.stringify({
			goals,
			// Closed and dropped goals, newest first (the service's order).
			closed: all ? all.filter((g) => g.status !== 'open') : null,
			loose,
			caps,
			loads: loads.map(({ nowLoad, activeGoals, ownedGoals, ...user }) => ({ user, now: nowLoad, goals: activeGoals, owns: ownedGoals })),
			people,
			prefill,
			isManager,
			me: { id: String(locals.user._id), username: locals.user.username }
		})
	);
};

/**
 * KBV2 — Active Tasks, the kanban front page (TASK-298; was the people board): one column per person,
 * each an ordered list of their tasks with project, final output and
 * deliverables. Read-only load; writes go through /api/kanban/people and
 * /api/kanban/memo.
 */
import { redirect } from '@sveltejs/kit';
import { connectDB } from '$lib/server/db';
import { requirePermission, hasPermission, isAdmin } from '$lib/server/permissions';
import { loadPeopleBoard } from '$lib/server/kanban/people-board';
import { recentMemos } from '$lib/server/kanban/memo';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'kanban:read');
	await connectDB();

	const [board, memos] = await Promise.all([loadPeopleBoard(), recentMemos()]);

	return JSON.parse(
		JSON.stringify({
			...board,
			memos,
			me: { id: String(locals.user._id), username: locals.user.username },
			canWrite: hasPermission(locals.user, 'kanban:write') || isAdmin(locals.user),
			// TASK-298: Prioritize / Push To Tier 1 use the commitment-point gate.
			canPrioritize: hasPermission(locals.user, 'kanban:replenish') || isAdmin(locals.user),
			// Mirrors the server check on the createUser op exactly.
			canCreateUser: hasPermission(locals.user, 'user:write'),
			memoConfigured: !!process.env.ANTHROPIC_API_KEY,
			voiceConfigured: !!process.env.OPENAI_API_KEY
		})
	);
};

export const config = { maxDuration: 60 };

/**
 * One plan. A draft (hub PRD 14 C3) is shown in the editor, with the gaps "Ask what's missing" lists;
 * a final plan shows its text as filed, the items it created with their list status, and what it supersedes.
 */
import { error, redirect } from '@sveltejs/kit';
import { requirePermission, hasPermission, isAdmin } from '$lib/server/permissions';
import { connectDB, PlanningDocument, KanbanTask, VoiceMemo } from '$lib/server/db';
import { listPeople } from '$lib/server/list/service';
import { ageDays } from '$lib/server/plans/logic';
import { planView } from '$lib/server/plans/service';
import { deriveListStatus } from '$lib/shared/list-status';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, params }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'kanban:read');
	await connectDB();

	const plan = (await PlanningDocument.findById(params.planId).lean()) as any;
	if (!plan) error(404, 'Plan not found.');

	const isDraft = plan.status === 'draft';
	const [meeting, people] = await Promise.all([
		plan.sourceMemoId ? (VoiceMemo.findById(plan.sourceMemoId).select('_id title recordedAt').lean() as Promise<any>) : null,
		isDraft ? listPeople() : []
	]);

	const [spawned, predecessor, successor] = await Promise.all([
		KanbanTask.find({ sourceRef: `plan:${plan._id}` })
			.select('_id trackingNumber title status listStatus assignee itemType tags archived')
			.sort({ createdAt: 1 })
			.lean() as Promise<any[]>,
		plan.supersedes ? PlanningDocument.findById(plan.supersedes).select('_id title version').lean() : null,
		PlanningDocument.findOne({ supersedes: plan._id }).select('_id title version').lean()
	]);

	return JSON.parse(
		JSON.stringify({
			plan,
			spawned: spawned.map((t) => ({
				id: String(t._id),
				trackingNumber: t.trackingNumber ?? null,
				title: t.title,
				listStatus: deriveListStatus(t),
				assignee: t.assignee?.username ?? null,
				milestone: t.itemType === 'milestone',
				tags: (t.tags ?? []).slice(0, 3),
				archived: t.archived === true
			})),
			predecessor,
			successor,
			// Hub PRD 14 C3.
			draft: isDraft ? planView(plan) : null,
			waitingDays: isDraft ? ageDays(plan.createdAt) : 0,
			meeting: meeting ? { id: String(meeting._id), title: meeting.title ?? 'Meeting' } : null,
			people: people.filter((p) => p.username !== 'voicenotes').map((p) => ({ username: p.username, name: p.displayName ?? p.username })),
			canWrite: hasPermission(locals.user, 'kanban:write') || isAdmin(locals.user)
		})
	);
};

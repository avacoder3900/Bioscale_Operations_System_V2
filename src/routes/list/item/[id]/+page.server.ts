/** One item in full (hub PRD 05 R10): fields, final output, deliverables, links, comments, sessions, activity. Writes go through /api/list. */
import { redirect } from '@sveltejs/kit';
import { requirePermission, hasPermission, isAdmin } from '$lib/server/permissions';
import { loadItemDetail } from '$lib/server/list/detail';
import { ListError, listPeople } from '$lib/server/list/service';
import { isListManager } from '$lib/server/list/http';
import { allowedWorkAreas } from '$lib/server/hub/work-areas';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, params }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'kanban:read');
	const [detail, people] = await Promise.all([
		loadItemDetail(params.id).catch((e) => {
			if (e instanceof ListError && e.code === 'NOT_FOUND') return null;
			throw e;
		}),
		listPeople()
	]);
	return JSON.parse(
		JSON.stringify({
			detail,
			people,
			isManager: isListManager(locals.user),
			allowedWorkAreas: allowedWorkAreas(locals.user),
			canSpawn: hasPermission(locals.user, 'agent:run') || isAdmin(locals.user),
			me: { id: String(locals.user._id), username: locals.user.username },
			canWrite: hasPermission(locals.user, 'kanban:write') || isAdmin(locals.user)
		})
	);
};

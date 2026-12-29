/** Archive: finished items that left the lists, most recently archived first. Reopen goes through the list API (PRD 04 R20). */
import { redirect } from '@sveltejs/kit';
import { requirePermission, hasPermission, isAdmin } from '$lib/server/permissions';
import { archiveClosed, loadArchive } from '$lib/server/list/detail';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'kanban:read');
	const page = await loadArchive({ before: url.searchParams.get('before') });
	return JSON.parse(
		JSON.stringify({
			...page,
			canWrite: hasPermission(locals.user, 'kanban:write') || isAdmin(locals.user)
		})
	);
};

export const actions: Actions = {
	/** Archive every Done or Dropped item now. */
	archiveClosed: async ({ locals }) => {
		if (!locals.user) redirect(302, '/login');
		requirePermission(locals.user, 'kanban:write');
		const count = await archiveClosed({ _id: String(locals.user._id), username: locals.user.username });
		return { success: true, count };
	}
};

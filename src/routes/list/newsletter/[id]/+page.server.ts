/** One newsletter issue: the text, and the records it was written from. A draft is shown to admins only. */
import { error, redirect } from '@sveltejs/kit';
import { requirePermission, isAdmin } from '$lib/server/permissions';
import { getNewsletter } from '$lib/server/newsletter/service';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, params }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'kanban:read');
	const admin = isAdmin(locals.user as any);
	const issue = await getNewsletter(params.id, { includeDrafts: admin });
	if (!issue) error(404, 'Newsletter not found');
	return { issue: JSON.parse(JSON.stringify(issue)), isAdmin: admin };
};

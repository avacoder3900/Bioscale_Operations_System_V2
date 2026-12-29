/** Newsletter: weekly issues, newest first. Drafts are shown to admins only; everyone with list access reads published issues. */
import { redirect } from '@sveltejs/kit';
import { requirePermission, isAdmin } from '$lib/server/permissions';
import { listNewsletters } from '$lib/server/newsletter/service';
import { weekRange } from '$lib/server/newsletter/gather';
import { addDays, labDay } from '$lib/server/voice-memos/checkin';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'kanban:read');
	const admin = isAdmin(locals.user as any);
	const issues = await listNewsletters({ includeDrafts: admin });
	const thisWeek = weekRange(labDay(new Date())).week;
	return { issues: JSON.parse(JSON.stringify(issues)), isAdmin: admin, thisWeek, lastWeek: addDays(thisWeek, -7) };
};

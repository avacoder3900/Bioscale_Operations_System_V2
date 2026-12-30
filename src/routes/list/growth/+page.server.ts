/** Growth overview (hub PRD 14 §5 D2): everyone's "want to grow in" beside the open holding items. Managers only; anyone else lands on their own growth page. */
import { redirect } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { isListManager } from '$lib/server/list/http';
import { countHolding } from '$lib/server/list/service';
import { loadGrowthOverview } from '$lib/server/people/goals';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'kanban:read');
	const meId = String(locals.user._id);
	if (!isListManager(locals.user)) redirect(302, `/list/person/${meId}/growth`);
	const [overview, holdingCount] = await Promise.all([loadGrowthOverview(), countHolding()]);
	return JSON.parse(JSON.stringify({ ...overview, holdingCount, meId }));
};

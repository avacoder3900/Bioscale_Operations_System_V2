/** The holding list: items that are nobody's yet, newest first, 100 a page (?before=<ISO> for the next). */
import { redirect } from '@sveltejs/kit';
import { requirePermission, hasPermission, isAdmin } from '$lib/server/permissions';
import { countHolding, countHoldingNeedsDetail, listPeople, loadHoldingNeedsDetail, loadHoldingPage } from '$lib/server/list/service';
import { closeTriageIfClear } from '$lib/server/list/pairing';
import { isListManager } from '$lib/server/list/http';
import { allowedWorkAreas } from '$lib/server/hub/work-areas';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'kanban:read');
	// PRD 13 R29: with holding empty, open triage items are done.
	const triage = await closeTriageIfClear().catch(() => ({ closed: 0, ownerIds: [] as string[] }));
	// PRD 14 A2: ?needs=1 shows only the items the task standard flags (worked out on read, so not paged).
	const needsOnly = url.searchParams.get('needs') === '1';
	const [page, people, total, needsDetailCount] = await Promise.all([
		needsOnly ? loadHoldingNeedsDetail().then((items) => ({ items, nextBefore: null })) : loadHoldingPage({ before: url.searchParams.get('before') }),
		listPeople(),
		countHolding(),
		needsOnly ? null : countHoldingNeedsDetail()
	]);
	return JSON.parse(
		JSON.stringify({
			items: page.items,
			nextBefore: page.nextBefore,
			total,
			needsOnly,
			needsDetailCount: needsDetailCount ?? page.items.length,
			isManager: isListManager(locals.user),
			allowedWorkAreas: allowedWorkAreas(locals.user),
			triageClosed: triage.ownerIds.includes(String(locals.user._id)),
			people,
			me: { id: String(locals.user._id), username: locals.user.username },
			canWrite: hasPermission(locals.user, 'kanban:write') || isAdmin(locals.user)
		})
	);
};

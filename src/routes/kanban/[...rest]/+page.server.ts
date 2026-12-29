/**
 * PRD 05 R8 — catch-all for retired board URLs. Nothing is a page under
 * /kanban any more (Journal and EOD check-in keep their own redirect stubs).
 * Query strings are dropped except on the task and plan routes.
 */
import { redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

const PERMANENT: Record<string, string> = {
	people: '/list/team',
	inventory: '/list/holding',
	capture: '/list/holding',
	replenish: '/list/holding',
	journal: '/list/voice/journal',
	eod: '/list/voice/checkin',
	archived: '/list/archive'
};

function safeDecode(s: string): string {
	try {
		return decodeURIComponent(s);
	} catch {
		return s;
	}
}

/** Where an old /kanban/<rest> URL lives now, and whether the move is permanent (308) or not (302). Pure, for tests. */
export function _retiredTarget(rest: string, search = ''): { status: 308 | 302; location: string } {
	const [first, second] = rest.split('/').filter(Boolean);
	const id = second ? encodeURIComponent(safeDecode(second)) : '';
	if (first === 'task' && id) return { status: 308, location: `/list/item/${id}${search}` };
	if (first === 'plans') return { status: 308, location: `/list/plans${id ? `/${id}` : ''}${search}` };
	const target = first ? PERMANENT[first] : undefined;
	if (target) return { status: 308, location: target };
	// roadmap, flow, analytics, policy and anything unknown
	return { status: 302, location: '/list' };
}

export const load: PageServerLoad = async ({ params, url }) => {
	const to = _retiredTarget(params.rest, url.search);
	redirect(to.status, to.location);
};

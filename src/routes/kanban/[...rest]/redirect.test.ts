import { describe, expect, it } from 'vitest';
import { _retiredTarget } from './+page.server';

describe('retired /kanban URLs (PRD 05 R8)', () => {
	it('sends the task page to the item page and keeps the query string', () => {
		expect(_retiredTarget('task/abc123')).toEqual({ status: 308, location: '/list/item/abc123' });
		expect(_retiredTarget('task/abc123', '?from=email')).toEqual({ status: 308, location: '/list/item/abc123?from=email' });
	});
	it('sends plans and a plan to /list/plans', () => {
		expect(_retiredTarget('plans')).toEqual({ status: 308, location: '/list/plans' });
		expect(_retiredTarget('plans/p1', '?v=2')).toEqual({ status: 308, location: '/list/plans/p1?v=2' });
	});
	it('sends the archive, people and tier 1 pages to their list pages without the query string', () => {
		expect(_retiredTarget('archived', '?x=1')).toEqual({ status: 308, location: '/list/archive' });
		expect(_retiredTarget('people')).toEqual({ status: 308, location: '/list/team' });
		expect(_retiredTarget('inventory')).toEqual({ status: 308, location: '/list/holding' });
		expect(_retiredTarget('journal')).toEqual({ status: 308, location: '/list/voice/journal' });
		expect(_retiredTarget('eod')).toEqual({ status: 308, location: '/list/voice/checkin' });
	});
	it('sends deleted board pages and anything unknown to /list with a 302', () => {
		for (const rest of ['flow', 'roadmap', 'policy', 'analytics', 'nope/deeper', 'task']) {
			expect(_retiredTarget(rest)).toEqual({ status: 302, location: '/list' });
		}
	});
	it('never lets an id carry a path or a host', () => {
		expect(_retiredTarget('task/%2F%2Fevil.example').location).toBe('/list/item/%2F%2Fevil.example');
	});
});

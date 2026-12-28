/**
 * TASK-298 — the two pure rules behind Active Tasks: which pushed tasks stay
 * hidden, and how prioritized work sorts.
 */
import { describe, it, expect } from 'vitest';
import { isParked, byPriority } from './people-board';

const at = (s: string) => new Date(s);

describe('isParked', () => {
	it('is false for a task that was never pushed', () => {
		expect(isParked({ status: 'captured' })).toBe(false);
	});
	it('hides a pushed task while it sits in Tier 1', () => {
		expect(isParked({ status: 'processed', parkedAt: at('2026-12-28') })).toBe(true);
		expect(isParked({ status: 'captured', parkedAt: at('2026-12-28') })).toBe(true);
	});
	it('shows it again once it is committed to the Board', () => {
		expect(isParked({ status: 'ready', parkedAt: at('2026-12-28') })).toBe(false);
	});
	it('stays visible after a later demote that was not a push', () => {
		const t = { status: 'processed', parkedAt: at('2026-12-28'), replenishment: { promotedAt: at('2026-12-29') } };
		expect(isParked(t)).toBe(false);
	});
	it('a commit older than the push does not un-hide it', () => {
		const t = { status: 'processed', parkedAt: at('2026-12-28'), replenishment: { promotedAt: at('2026-12-01') } };
		expect(isParked(t)).toBe(true);
	});
});

describe('byPriority', () => {
	it('puts prioritized first, most recently prioritized on top, and keeps the rest in order', () => {
		const tasks = [
			{ id: 'a', status: 'wip' },
			{ id: 'b', status: 'ready', prioritized: true, prioritizedAt: at('2026-12-01') },
			{ id: 'c', status: 'captured' },
			{ id: 'd', status: 'wip', prioritized: true, prioritizedAt: at('2026-12-20') },
			{ id: 'e', status: 'done', prioritized: true, prioritizedAt: at('2026-12-25') }
		];
		expect([...tasks].sort(byPriority).map((t) => t.id)).toEqual(['d', 'b', 'a', 'c', 'e']);
	});
});

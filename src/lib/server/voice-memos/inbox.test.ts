import { describe, expect, it, vi } from 'vitest';

vi.mock('$lib/server/db', () => ({ connectDB: async () => {}, VoiceMemo: {}, KanbanTask: {}, KanbanMemo: {}, User: {} }));

import { describeOp, heldOps, memoCard, STALE_PENDING_MS } from './inbox';

const op = (over: any = {}) => ({ taskId: 't1', note: null, status: null, blockedReason: null, dueDate: null, deliverableUpdates: [], addDeliverables: [], addTags: [], assignee: null, title: null, ...over });

describe('describeOp', () => {
	it('says what the change would do', () => {
		expect(describeOp(op({ status: 'blocked', blockedReason: 'on the fixture' }))).toBe('→ Waiting: on the fixture');
		expect(describeOp(op({ status: 'on_list' }))).toBe('→ On list (reopened)');
		expect(describeOp(op({ title: 'New name', assignee: 'nick', dueDate: '2027-01-05' }))).toBe("rename to 'New name' · give to nick · due 2027-01-05");
		expect(describeOp(op({ assignee: 'holding', note: 'nobody has room' }))).toBe('move to holding · nobody has room');
		expect(describeOp(op({ addDeliverables: ['a', 'b'], addTags: ['SPU'] }))).toBe('add 2 step(s) · tag SPU');
		expect(describeOp(null)).toBe('');
	});
});

describe('heldOps — operations that wait on the KanbanMemo', () => {
	const at = new Date('2026-12-29T19:00:00Z');
	const km = {
		_id: 'km1',
		appliedAt: at,
		results: [
			{ kind: 'create', taskId: 'new1', title: 'New', state: 'applied', done: ['Created'], problems: [] },
			{ kind: 'update', taskId: 't1', title: 'Deck calibration', state: 'pending', ownerId: 'u2', ownerUsername: 'alejandro', op: op({ status: 'done' }), problems: [] },
			{ kind: 'update', taskId: 't2', title: 'Other', state: 'confirmed', ownerId: 'u2', ownerUsername: 'alejandro', decidedBy: 'alejandro', op: op({ note: 'ok' }), problems: [] }
		]
	};

	it('keeps the index of the result, so a decision points at the right operation', () => {
		const held = heldOps(km, at);
		expect(held.map((h) => [h.index, h.state, h.kanbanMemoId])).toEqual([[1, 'pending', 'km1'], [2, 'confirmed', 'km1']]);
		expect(held[0]).toMatchObject({ taskId: 't1', title: 'Deck calibration', ownerId: 'u2', ownerUsername: 'alejandro', change: '→ Done', stale: false });
		expect(held[1].decidedBy).toBe('alejandro');
	});

	it('R35: only a pending one goes stale, after seven days', () => {
		const later = new Date(at.getTime() + STALE_PENDING_MS + 1);
		expect(heldOps(km, later).map((h) => h.stale)).toEqual([true, false]);
		expect(heldOps(km, new Date(at.getTime() + STALE_PENDING_MS - 1))[0].stale).toBe(false);
	});

	it('a memo with no results holds nothing', () => {
		expect(heldOps({ _id: 'km2' })).toEqual([]);
		expect(heldOps(null)).toEqual([]);
	});
});

describe('memoCard', () => {
	const base = { _id: 'm1', kind: 'eod', speaker: { _id: 'u1', username: 'jacob' }, transcript: 'one two three', recordedAt: new Date('2026-12-29T23:00:00Z') };

	it('carries the ambiguous-initials flag, the audit reason and the held operations; dismissed unresolved lines are gone', () => {
		const held = heldOps({ _id: 'km1', results: [{ taskId: 't1', title: 'T', state: 'pending', op: op({ status: 'done' }) }] });
		const card = memoCard({ ...base, ambiguousInitials: 'JQ', effects: { status: 'ok', reason: 'Voice eod m1', unresolved: ['Which bracket?'], kanbanMemoId: 'km1' } }, held);
		expect(card).toMatchObject({ ambiguousInitials: 'JQ', wordCount: 3, minutesEstimated: true });
		expect(card.effects).toMatchObject({ reason: 'Voice eod m1', unresolved: ['Which bracket?'], kanbanMemoId: 'km1' });
		expect(card.effects.pending).toHaveLength(1);
		expect(memoCard({ ...base, effects: { unresolved: ['x'], unresolvedDismissedAt: new Date() } }).effects.unresolved).toEqual([]);
		expect(memoCard(base).ambiguousInitials).toBeNull();
	});

	it('never includes the raw webhook body', () => {
		expect(JSON.stringify(memoCard({ ...base, raw: { secret: 'x' } }))).not.toContain('secret');
	});
});

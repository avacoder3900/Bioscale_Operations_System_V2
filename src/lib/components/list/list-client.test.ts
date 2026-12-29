import { describe, expect, it } from 'vitest';
import { TITLE_MESSAGE, bracketRows, inView, optimisticItem, optimisticRows, titleProblem, type ListItem } from './list-client';

const people = [
	{ _id: 'me', username: 'jacob' },
	{ _id: 'u2', username: 'nick' }
];
const ctx = { meId: 'me', people };
function item(over: Partial<ListItem> = {}): ListItem {
	return {
		id: 't1', trackingNumber: 'TASK-1', title: 'Test A', description: null, listStatus: 'on_list',
		assignee: { _id: 'me', username: 'jacob' }, project: null, tags: [], dueDate: null, workMode: 'either', workArea: 'none',
		onListSince: null, daysOnList: 4, personRank: 2, listPriority: null, priorityReason: null, managerPinned: false, routine: null,
		source: null, sourceRef: null, waitingOn: null, waitingReason: null, deliverables: [], activeSession: null, updatedAt: '',
		rankedAt: null, rankedBy: null, handOrderedOn: null, pinnedBy: null, pinnedAt: null, reviewerId: null, review: null,
		reviewPending: false, managerNote: null, derivedStatus: null, doneWhen: null, summary: null, needs: [], needsText: null, estimateDays: null, effortDays: null,
		...over
	};
}

describe('optimisticItem (PRD 04 §8.1)', () => {
	it('moves between open statuses without touching owner or age', () => {
		const next = optimisticItem(item(), { status: 'doing' }, ctx);
		expect(next.listStatus).toBe('doing');
		expect(next.assignee?._id).toBe('me');
		expect(next.daysOnList).toBe(4);
	});
	it('shows the waiting-on text and clears it on leaving Waiting', () => {
		const waiting = optimisticItem(item(), { status: 'waiting', waitingOn: ' vendor reply ' }, ctx);
		expect(waiting).toMatchObject({ listStatus: 'waiting', waitingOn: 'vendor reply' });
		expect(optimisticItem(waiting, { status: 'on_list' }, ctx)).toMatchObject({ listStatus: 'on_list', waitingOn: null, waitingReason: null });
	});
	it('take from holding lands On List with the age reset', () => {
		const holding = item({ listStatus: 'holding', assignee: null, daysOnList: 9 });
		expect(optimisticItem(holding, { assigneeId: 'me' }, ctx)).toMatchObject({ listStatus: 'on_list', assignee: { _id: 'me', username: 'jacob' }, daysOnList: 0 });
	});
	it('a give keeps Doing and Waiting', () => {
		expect(optimisticItem(item({ listStatus: 'doing' }), { assigneeId: 'u2' }, ctx)).toMatchObject({ listStatus: 'doing', assignee: { _id: 'u2', username: 'nick' } });
	});
	it('to holding takes the owner off, by assignee or by status', () => {
		for (const change of [{ assigneeId: null }, { status: 'holding' as const }]) {
			expect(optimisticItem(item({ listStatus: 'doing', managerPinned: true }), change, ctx)).toMatchObject({ listStatus: 'holding', assignee: null, managerPinned: false });
		}
	});
	it('starting an ownerless holding item takes it; reopening an ownerless closed item goes to holding', () => {
		expect(optimisticItem(item({ listStatus: 'holding', assignee: null }), { status: 'doing' }, ctx)).toMatchObject({ listStatus: 'doing', assignee: { _id: 'me' } });
		expect(optimisticItem(item({ listStatus: 'done', assignee: null }), { status: 'on_list' }, ctx)).toMatchObject({ listStatus: 'holding', assignee: null });
	});
	it('reopening resets the days badge', () => {
		expect(optimisticItem(item({ listStatus: 'done' }), { status: 'on_list' }, ctx)).toMatchObject({ listStatus: 'on_list', daysOnList: 0 });
	});
	it('applies field edits and ignores unknown keys', () => {
		const next = optimisticItem(item(), { patch: { title: ' New ', tags: ['A', ' b '], dueDate: '2027-01-05', project: '', workArea: 'bims', bogus: 1 } }, ctx);
		expect(next).toMatchObject({ title: 'New', tags: ['a', 'b'], dueDate: '2027-01-05T12:00:00.000Z', project: null, workArea: 'bims' });
		expect('bogus' in next).toBe(false);
	});
	it('does not change the item it was given', () => {
		const before = item();
		optimisticItem(before, { status: 'done', patch: { title: 'x' } }, ctx);
		expect(before).toMatchObject({ listStatus: 'on_list', title: 'Test A' });
	});
});

describe('optimisticRows / inView', () => {
	const rows = [item(), item({ id: 't2', title: 'B' })];
	it('a person list keeps Done (done today) and drops what was given away, dropped or sent to holding', () => {
		const view = { kind: 'person' as const, ownerId: 'me' };
		expect(optimisticRows(rows, 't1', { status: 'done' }, { ...ctx, view }).map((r) => r.listStatus)).toEqual(['done', 'on_list']);
		for (const change of [{ assigneeId: 'u2' }, { assigneeId: null }, { status: 'dropped' as const }]) {
			expect(optimisticRows(rows, 't1', change, { ...ctx, view }).map((r) => r.id)).toEqual(['t2']);
		}
	});
	it('holding drops a row once it is taken or dropped', () => {
		const holding = [item({ listStatus: 'holding', assignee: null })];
		const view = { kind: 'holding' as const };
		expect(optimisticRows(holding, 't1', { assigneeId: 'me' }, { ...ctx, view })).toEqual([]);
		expect(optimisticRows(holding, 't1', { patch: { title: 'Renamed' } }, { ...ctx, view })[0].title).toBe('Renamed');
		expect(inView(item({ listStatus: 'dropped', assignee: null }), view)).toBe(false);
	});
});

describe('titleProblem (R7)', () => {
	it('gives the fixed message for an empty or over-long title', () => {
		expect(titleProblem('   ')).toBe(TITLE_MESSAGE);
		expect(titleProblem('x'.repeat(201))).toBe(TITLE_MESSAGE);
		expect(titleProblem('ok')).toBeNull();
		expect(titleProblem(' ' + 'x'.repeat(200) + ' ')).toBeNull();
	});
});

describe('Done, next… (hub PRD 14 B)', () => {
	it('shows the item as done at once; the follow-up comes with the server answer', () => {
		const next = optimisticItem(item({ listStatus: 'waiting', waitingOn: 'vendor', managerNote: 'From jacob: first' }), { followUp: { title: 'Try one shim layer' } }, ctx);
		expect(next).toMatchObject({ listStatus: 'done', waitingOn: null, managerNote: null, assignee: { _id: 'me' } });
	});
	it('a holding item leaves holding, and a person’s list keeps the done row for today', () => {
		const held = item({ listStatus: 'holding', assignee: null });
		expect(optimisticRows([held], held.id, { followUp: { title: 'Next' } }, { ...ctx, view: { kind: 'holding' } })).toEqual([]);
		const mine = item();
		expect(optimisticRows([mine], mine.id, { followUp: { title: 'Next' } }, { ...ctx, view: { kind: 'person', ownerId: 'me' } })[0].listStatus).toBe('done');
	});
});

describe('bracketRows (PRD 14 E1)', () => {
	const rows = ['a', 'h', 'x', 'a2', 'y', 'h2'].map((id) => ({ id }));
	const pair = (agentId: string, handsOnId: string) => ({ agentId, handsOnId, text: `${agentId}+${handsOnId}`, sized: true });
	it('groups a pair whose rows are neighbours, agent first', () => {
		const out = bracketRows(rows, [pair('a', 'h')]);
		expect(out.map((g) => g.items.map((i) => i.id).join('+'))).toEqual(['a+h', 'x', 'a2', 'y', 'h2']);
		expect(out[0].pair?.text).toBe('a+h');
		expect(out[1].pair).toBeNull();
	});
	it('drops the bracket when the two rows are no longer together', () => {
		expect(bracketRows(rows, [pair('a2', 'h2')]).every((g) => g.pair === null)).toBe(true);
		expect(bracketRows(rows, [pair('h', 'a')]).every((g) => g.pair === null)).toBe(true);
	});
	it('gives one group per row when there are no pairs', () => {
		expect(bracketRows(rows, null)).toHaveLength(6);
		expect(bracketRows([], [pair('a', 'h')])).toEqual([]);
	});
});

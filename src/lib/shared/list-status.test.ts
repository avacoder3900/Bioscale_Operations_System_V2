import { describe, expect, it } from 'vitest';
import {
	LEGACY_STATUS_FOR,
	LIST_STATUSES,
	LIST_STATUS_META,
	OPEN_LIST_STATUSES,
	deriveListStatus,
	isListStatus
} from './list-status';
import { ALL_STATUSES } from './kanban-status';

describe('list statuses', () => {
	it('has the six statuses with their labels', () => {
		expect([...LIST_STATUSES]).toEqual(['holding', 'on_list', 'doing', 'waiting', 'done', 'dropped']);
		expect(LIST_STATUSES.map((s) => LIST_STATUS_META[s].label)).toEqual(['Holding', 'On list', 'Doing', 'Waiting', 'Done', 'Dropped']);
		expect([...OPEN_LIST_STATUSES]).toEqual(['on_list', 'doing', 'waiting']);
	});

	it('recognises list statuses', () => {
		expect(isListStatus('doing')).toBe(true);
		expect(isListStatus('wip')).toBe(false);
		expect(isListStatus(undefined)).toBe(false);
	});
});

describe('deriveListStatus', () => {
	const owner = { _id: 'u1' };

	it('keeps a stored list status', () => {
		expect(deriveListStatus({ listStatus: 'waiting', status: 'wip', assignee: owner })).toBe('waiting');
	});

	it('ignores a stored value that is not a list status', () => {
		expect(deriveListStatus({ listStatus: 'wip', status: 'wip' })).toBe('doing');
	});

	it('maps the closed and working legacy statuses', () => {
		expect(deriveListStatus({ status: 'done' })).toBe('done');
		expect(deriveListStatus({ status: 'declined' })).toBe('dropped');
		expect(deriveListStatus({ status: 'wip' })).toBe('doing');
		for (const status of ['waiting', 'blocked', 'review']) expect(deriveListStatus({ status })).toBe('waiting');
	});

	it('maps the queue statuses by whether someone has the task', () => {
		for (const status of ['ready', 'captured', 'processed', 'icebox']) {
			expect(deriveListStatus({ status, assignee: owner })).toBe('on_list');
			expect(deriveListStatus({ status })).toBe('holding');
			expect(deriveListStatus({ status, assignee: null })).toBe('holding');
			expect(deriveListStatus({ status, assignee: {} })).toBe('holding');
		}
	});

	it('gives every legacy status a list status', () => {
		for (const status of ALL_STATUSES) expect(isListStatus(deriveListStatus({ status, assignee: owner }))).toBe(true);
	});
});

describe('LEGACY_STATUS_FOR', () => {
	it('is the dual-write mapping', () => {
		expect(LEGACY_STATUS_FOR).toEqual({
			holding: 'captured',
			on_list: 'ready',
			doing: 'wip',
			waiting: 'waiting',
			done: 'done',
			dropped: 'declined'
		});
	});

	it('writes only real legacy statuses, and reading them back gives the same list status', () => {
		for (const s of LIST_STATUSES) {
			const legacy = LEGACY_STATUS_FOR[s];
			expect((ALL_STATUSES as readonly string[]).includes(legacy)).toBe(true);
			const assignee = s === 'holding' ? null : { _id: 'u1' };
			expect(deriveListStatus({ status: legacy, assignee })).toBe(s);
		}
	});
});

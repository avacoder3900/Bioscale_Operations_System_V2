import { describe, expect, it } from 'vitest';
import { ListError } from './logic';
import { COMMENT_MAX, LINK_INVERSE, cleanComment, cleanDeliverableTitles, describeActivity } from './detail-logic';

describe('cleanComment', () => {
	it('trims and accepts 1–4000 characters', () => {
		expect(cleanComment('  hello  ')).toBe('hello');
		expect(cleanComment('x'.repeat(COMMENT_MAX))).toHaveLength(COMMENT_MAX);
	});
	it('refuses empty, too long and non-text with INVALID_INPUT', () => {
		for (const bad of ['', '   ', 'x'.repeat(COMMENT_MAX + 1), null, 5]) {
			try {
				cleanComment(bad);
				expect.unreachable();
			} catch (e) {
				expect(e).toBeInstanceOf(ListError);
				expect((e as ListError).code).toBe('INVALID_INPUT');
				expect((e as ListError).status).toBe(400);
			}
		}
	});
});

describe('cleanDeliverableTitles', () => {
	it('trims, collapses spaces, skips blanks and cuts to 200 characters', () => {
		expect(cleanDeliverableTitles(['  Draft   SOP ', '', 7, 'y'.repeat(250)])).toEqual(['Draft SOP', 'y'.repeat(200)]);
		expect(cleanDeliverableTitles('One')).toEqual(['One']);
	});
	it('refuses a list with no usable title', () => {
		expect(() => cleanDeliverableTitles(['', '  '])).toThrow(ListError);
		expect(() => cleanDeliverableTitles(undefined)).toThrow('Give the deliverable a title.');
	});
});

describe('describeActivity', () => {
	it('words list entries with list status labels', () => {
		expect(describeActivity('list.status', { from: 'on_list', to: 'waiting', waitingOn: 'vendor reply' })).toEqual({
			label: 'Status',
			text: 'On list → Waiting · waiting on vendor reply'
		});
		expect(describeActivity('list.assign', { from: null, to: 'nick', kind: 'take' })).toEqual({ label: 'Taken', text: 'From holding' });
		expect(describeActivity('list.assign', { from: 'nick', to: 'zane', kind: 'give' })).toEqual({ label: 'Given', text: 'nick → zane' });
		expect(describeActivity('list.assign', { from: 'nick', to: null, kind: 'holding' })).toEqual({ label: 'To Holding', text: 'From nick' });
		expect(describeActivity('list.create', { assignee: null }).text).toBe('In holding');
	});
	it('names what a list.update changed', () => {
		expect(describeActivity('list.update', { title: 'x', dueDate: null, via: 'list' })).toEqual({ label: 'Edited', text: 'title, due date' });
		expect(describeActivity('list.update', { comment: 'hi', via: 'list' }).label).toBe('Comment');
		expect(describeActivity('list.update', { deliverable: 'Draft', status: 'in_progress', via: 'list' })).toEqual({
			label: 'Deliverable',
			text: 'Draft · in progress'
		});
		expect(describeActivity('list.update', { finalOutput: null, via: 'list' })).toEqual({ label: 'Final Output', text: 'Cleared' });
	});
	it('still shows entries written by the old board', () => {
		expect(describeActivity('task_moved', { fromStatus: 'ready', toStatus: 'wip' })).toEqual({ label: 'Moved', text: 'ready → wip' });
		expect(describeActivity('link_added', null)).toEqual({ label: 'Link Added', text: '' });
	});
});

describe('links', () => {
	it('reads a link from the other side as its inverse', () => {
		expect(LINK_INVERSE.blocks).toBe('blocked_by');
		expect(LINK_INVERSE.blocked_by).toBe('blocks');
		expect(LINK_INVERSE.relates_to).toBe('relates_to');
	});
});

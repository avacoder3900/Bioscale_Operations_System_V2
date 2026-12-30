import { describe, expect, it } from 'vitest';
import {
	ListError,
	capTags,
	cleanTitle,
	compareListOrder,
	effectiveListStatus,
	labDaysBetween,
	mapListItem,
	mergeOrder,
	normalizeListTags,
	planStatusChange,
	type ListItem
} from './logic';

const owner = { _id: 'u1', username: 'jacob' };
const NOW = new Date('2026-12-29T18:00:00Z'); // noon in the lab (America/Chicago, UTC-6)

describe('labDaysBetween', () => {
	it('counts lab calendar days, not 24-hour spans', () => {
		// 23:30 lab time on the 28th → 00:30 lab time on the 29th is one day.
		expect(labDaysBetween(new Date('2026-12-29T05:30:00Z'), new Date('2026-12-29T06:30:00Z'))).toBe(1);
		// 03:00 UTC on the 29th is still the 28th in the lab.
		expect(labDaysBetween(new Date('2026-12-29T03:00:00Z'), new Date('2026-12-29T05:00:00Z'))).toBe(0);
	});

	it('is 0 for today, for nothing, and never negative', () => {
		expect(labDaysBetween(NOW, NOW)).toBe(0);
		expect(labDaysBetween(null, NOW)).toBe(0);
		expect(labDaysBetween('not a date', NOW)).toBe(0);
		expect(labDaysBetween(new Date('2026-12-31T18:00:00Z'), NOW)).toBe(0);
	});

	it('counts across a daylight-saving change', () => {
		expect(labDaysBetween(new Date('2026-03-06T18:00:00Z'), new Date('2026-03-09T17:00:00Z'))).toBe(3);
	});
});

describe('effectiveListStatus', () => {
	it('puts open work nobody owns in holding', () => {
		expect(effectiveListStatus({ status: 'wip' })).toBe('holding');
		expect(effectiveListStatus({ listStatus: 'on_list' })).toBe('holding');
	});
	it('puts an owned holding item on the list', () => {
		expect(effectiveListStatus({ listStatus: 'holding', assignee: owner })).toBe('on_list');
	});
	it('leaves closed items alone', () => {
		expect(effectiveListStatus({ status: 'done' })).toBe('done');
		expect(effectiveListStatus({ status: 'declined', assignee: owner })).toBe('dropped');
	});
});

describe('mapListItem', () => {
	it('maps a legacy document with defaults', () => {
		const item = mapListItem(
			{ _id: 't1', title: 'Old task', status: 'wip', assignee: owner, statusChangedAt: new Date('2026-12-26T18:00:00Z'), createdAt: new Date('2026-12-01T18:00:00Z') },
			NOW
		);
		expect(item).toMatchObject({
			id: 't1',
			trackingNumber: null,
			listStatus: 'doing',
			assignee: owner,
			workMode: 'either',
			workArea: 'none',
			daysOnList: 3,
			personRank: 0,
			listPriority: null,
			managerPinned: false,
			routine: null,
			activeSession: null,
			tags: [],
			deliverables: []
		});
	});

	it('prefers onListSince and carries the list fields', () => {
		const item = mapListItem(
			{
				_id: 't2',
				trackingNumber: 'TASK-012',
				title: 'Wipe benches',
				listStatus: 'on_list',
				status: 'ready',
				assignee: owner,
				onListSince: new Date('2026-12-29T15:00:00Z'),
				statusChangedAt: new Date('2026-12-20T15:00:00Z'),
				workMode: 'hands_on',
				routine: { kind: 'cleaning', scheduleId: 's1', occurrenceDate: '2026-12-29' },
				deliverables: [{ _id: 'd1', title: 'Step', status: 'done' }],
				managerPinned: true,
				listPriority: 80,
				updatedAt: new Date('2026-12-29T15:00:00Z')
			},
			NOW
		);
		expect(item.daysOnList).toBe(0);
		expect(item.onListSince).toBe('2026-12-29T15:00:00.000Z');
		expect(item.workMode).toBe('hands_on');
		expect(item.routine).toEqual({ kind: 'cleaning', scheduleId: 's1', occurrenceDate: '2026-12-29' });
		expect(item.deliverables).toEqual([{ id: 'd1', title: 'Step', status: 'done', note: null }]);
		expect(item.managerPinned).toBe(true);
		expect(item.listPriority).toBe(80);
	});

	it('does not treat an empty routine object as a routine', () => {
		expect(mapListItem({ _id: 't3', title: 'x', routine: {} }, NOW).routine).toBeNull();
	});

	it('shows a legacy blocked reason as the waiting reason', () => {
		expect(mapListItem({ _id: 't4', title: 'x', status: 'blocked', assignee: owner, blockedReason: 'no parts' }, NOW)).toMatchObject({
			listStatus: 'waiting',
			waitingReason: 'no parts'
		});
	});
});

describe('compareListOrder', () => {
	const mk = (id: string, personRank: number, onListSince: string, managerPinned = false) =>
		({ id, personRank, onListSince, managerPinned }) as ListItem;
	it('sorts pinned first, then by rank, unranked last by when they arrived', () => {
		const items = [
			mk('new-unranked', 0, '2026-12-29T00:00:00Z'),
			mk('second', 2, '2026-12-01T00:00:00Z'),
			mk('old-unranked', 0, '2026-12-20T00:00:00Z'),
			mk('pinned', 9, '2026-12-28T00:00:00Z', true),
			mk('first', 1, '2026-12-28T00:00:00Z')
		];
		expect(items.sort(compareListOrder).map((i) => i.id)).toEqual(['pinned', 'first', 'second', 'old-unranked', 'new-unranked']);
	});
});

describe('planStatusChange', () => {
	it('dual-writes the legacy status and stamps the dates', () => {
		const c = planStatusChange({ listStatus: 'on_list', status: 'ready', assignee: owner, committedAt: new Date(0) }, 'doing', NOW);
		expect(c.$set).toEqual({ listStatus: 'doing', status: 'wip', statusChangedAt: NOW, wipDate: NOW });
		expect(c.transition).toEqual({ fromStatus: 'ready', toStatus: 'wip' });
	});

	it('sets committedAt the first time an item leaves holding', () => {
		const first = planStatusChange({ status: 'captured' }, 'on_list', NOW);
		expect(first.$set.committedAt).toBe(NOW);
		expect(first.$set.readyDate).toBe(NOW);
		const again = planStatusChange({ status: 'captured', committedAt: new Date(1) }, 'on_list', NOW);
		expect(again.$set.committedAt).toBeUndefined();
		expect(planStatusChange({ status: 'captured' }, 'dropped', NOW).$set.committedAt).toBeUndefined();
	});

	it('stores the waiting fields, and clears them on the way out', () => {
		const inn = planStatusChange({ listStatus: 'doing', status: 'wip', assignee: owner }, 'waiting', NOW, { reason: ' vendor ', waitingOn: ' Acme ' });
		expect(inn.$set).toMatchObject({ status: 'waiting', waitingReason: 'vendor', waitingOn: 'Acme', waitingDate: NOW });
		const out = planStatusChange({ listStatus: 'waiting', status: 'waiting', assignee: owner, waitingOn: 'Acme' }, 'doing', NOW);
		expect(out.$unset).toMatchObject({ waitingReason: '', waitingOn: '' });
	});

	it('records a drop reason and the done date', () => {
		expect(planStatusChange({ listStatus: 'doing', status: 'wip', assignee: owner }, 'dropped', NOW, { reason: 'not needed' }).$set).toMatchObject({
			status: 'declined',
			declineReason: 'not needed',
			declinedDate: NOW
		});
		expect(planStatusChange({ listStatus: 'doing', status: 'wip', assignee: owner }, 'done', NOW).$set.completedDate).toBe(NOW);
	});

	it('restarts the clock and un-archives on a reopen', () => {
		const c = planStatusChange({ listStatus: 'done', status: 'done', assignee: owner, archived: true }, 'on_list', NOW);
		expect(c.$set).toMatchObject({ archived: false, onListSince: NOW, status: 'ready' });
		expect(c.$unset.archivedAt).toBe('');
	});

	it('clears onListSince on the way to holding', () => {
		const c = planStatusChange({ listStatus: 'doing', status: 'wip', assignee: owner }, 'holding', NOW);
		expect(c.$set.status).toBe('captured');
		expect(c.$unset.onListSince).toBe('');
	});

	it('writes no transition and no stamps when nothing moves', () => {
		const c = planStatusChange({ listStatus: 'doing', status: 'wip', assignee: owner }, 'doing', NOW);
		expect(c.transition).toBeNull();
		expect(c.$set).toEqual({ listStatus: 'doing', status: 'wip' });
	});

	it('normalises a legacy status that maps to the same list status', () => {
		const c = planStatusChange({ status: 'blocked', assignee: owner }, 'waiting', NOW);
		expect(c.transition).toEqual({ fromStatus: 'blocked', toStatus: 'waiting' });
		expect(c.$set.statusChangedAt).toBeUndefined();
	});
});

describe('mergeOrder', () => {
	it('puts the requested ids first and keeps the rest in order', () => {
		expect(mergeOrder(['a', 'b', 'c', 'd'], ['c', 'a'])).toEqual(['c', 'a', 'b', 'd']);
	});
	it('ignores unknown and repeated ids', () => {
		expect(mergeOrder(['a', 'b'], ['x', 'b', 'b', 'a'])).toEqual(['b', 'a']);
	});
});

describe('input rules', () => {
	it('requires a title of 1–200 characters', () => {
		expect(cleanTitle('  Fix it  ')).toBe('Fix it');
		for (const bad of ['', '   ', 'x'.repeat(201), undefined, 5]) {
			expect(() => cleanTitle(bad)).toThrow(ListError);
		}
		try {
			cleanTitle('');
		} catch (e) {
			expect((e as ListError).code).toBe('TITLE_REQUIRED');
			expect((e as ListError).status).toBe(400);
		}
		expect(new ListError('NOT_FOUND', 'Item not found.').status).toBe(404);
	});
	it('caps tags at 12 of 40 characters', () => {
		const tags = [...Array.from({ length: 14 }, (_, i) => `t${i}`), 'x'.repeat(41)];
		expect(capTags(tags)).toHaveLength(12);
		expect(capTags(['x'.repeat(41), 'ok'])).toEqual(['ok']);
	});
});

describe('normalizeListTags (R13)', () => {
	it('trims, lower-cases and de-duplicates, keeping the first of each', () => {
		expect(normalizeListTags(['  Firmware ', 'firmware', 'Lab   Bench', '', 'SOP'])).toEqual(['firmware', 'lab bench', 'sop']);
	});
	it('drops tags over 40 characters and anything past twelve, without an error', () => {
		expect(normalizeListTags(['x'.repeat(41), 'ok'])).toEqual(['ok']);
		const many = Array.from({ length: 20 }, (_, i) => `tag${i}`);
		expect(normalizeListTags(many)).toEqual(many.slice(0, 12));
	});
	it('accepts a comma-separated string and ignores anything that is not text', () => {
		expect(normalizeListTags('A, b ,a')).toEqual(['a', 'b']);
		expect(normalizeListTags([1, null, 'ok'])).toEqual(['ok']);
		expect(normalizeListTags(undefined)).toEqual([]);
	});
});

describe('derivedStatus (R31)', () => {
	it('marks an ownerless legacy wip or blocked item that is shown in holding', () => {
		expect(mapListItem({ _id: 'a', title: 't', status: 'wip' }, NOW)).toMatchObject({ listStatus: 'holding', derivedStatus: 'doing' });
		expect(mapListItem({ _id: 'b', title: 't', status: 'blocked' }, NOW)).toMatchObject({ listStatus: 'holding', derivedStatus: 'waiting' });
	});
	it('is null for plain holding and for owned items', () => {
		expect(mapListItem({ _id: 'c', title: 't', status: 'captured' }, NOW).derivedStatus).toBeNull();
		expect(mapListItem({ _id: 'd', title: 't', status: 'wip', assignee: owner }, NOW).derivedStatus).toBeNull();
	});
});

describe('ListError codes (R37)', () => {
	it('maps NOT_FOUND to 404 and the input codes to 400', () => {
		expect(new ListError('NOT_FOUND', 'x').status).toBe(404);
		for (const code of ['TITLE_REQUIRED', 'ASSIGNEE_INVALID', 'ASSIGNEE_REQUIRED', 'INVALID_STATUS', 'DUPLICATE_ROUTINE'] as const) {
			expect(new ListError(code, 'x').status).toBe(400);
		}
	});
});

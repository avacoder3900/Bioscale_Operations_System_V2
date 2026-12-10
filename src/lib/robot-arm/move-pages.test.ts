import { describe, expect, it } from 'vitest';
import {
	AUTO_MORE_MAX,
	countMatching,
	cursorQuery,
	devicesShowing,
	encodeCursors,
	filterMoves,
	horizon,
	kindCounts,
	mergeMoves,
	mergePages,
	pageOf,
	parseCap,
	parseCursors,
	shouldAutoLoad,
	visibleMoves,
	type DevicePage,
	type MoveBucket
} from './move-pages';
import { ALL_SELECTED, type MoveSelection } from './move-types';

let n = 0;
const row = (o: { device?: string; kind: string; servo?: number | null; goals?: Record<string, number> | null; at?: string }) => ({
	_id: `r${++n}`,
	at: o.at ?? '2026-12-10T10:00:00.000Z',
	device: o.device,
	kind: o.kind,
	servo: o.servo ?? null,
	goals: o.goals ?? null
});

const armMove1 = row({ kind: 'move', servo: 1 });
const armMove2 = row({ device: 'arm', kind: 'move', servo: 2 });
const armHold = row({ kind: 'hold', goals: { '3': 2000 } });
const armPlay = row({ kind: 'play' });
const armFire = row({ kind: 'fire' });
const aspirate = row({ device: 'ot2', kind: 'aspirate' });
const oddOt2 = row({ device: 'ot2', kind: 'someNewCommand' });
const hop = row({ device: 'link', kind: 'ot2_call' });
const pin = row({ device: 'gpio', kind: 'gpio_on' });
const stream = row({ device: 'video', kind: 'video_stream_start' });
const ROWS = [armMove1, armMove2, armHold, armPlay, armFire, aspirate, oddOt2, hop, pin, stream];

const sel = (o: Partial<MoveSelection>): MoveSelection => ({ ...ALL_SELECTED, ...o });
const ids = (rs: { _id: string }[]) => rs.map((r) => r._id);

describe('filterMoves', () => {
	it('all on shows every row', () => {
		expect(filterMoves(ROWS, ALL_SELECTED, null)).toHaveLength(ROWS.length);
	});

	it('devices: only the devices on; a row with no device is the arm', () => {
		expect(ids(filterMoves(ROWS, sel({ devices: ['ot2', 'gpio'] }), null))).toEqual(ids([aspirate, oddOt2, pin]));
		expect(ids(filterMoves(ROWS, sel({ devices: ['arm'] }), null))).toEqual(ids([armMove1, armMove2, armHold, armPlay, armFire]));
	});

	it('groups: only the kinds of the groups on, per device', () => {
		const got = filterMoves(ROWS, sel({ groups: ['arm:servo', 'ot2:liquid', 'link:hop', 'gpio:pin', 'video:stream'] }), null);
		expect(ids(got)).toEqual(ids([armMove1, armMove2, aspirate, hop, pin, stream]));
	});

	it('groups: ot2:other takes every OT-2 kind no group names, not the off groups', () => {
		const others = sel({ groups: ['ot2:other'], devices: ['ot2'] });
		expect(ids(filterMoves(ROWS, others, null))).toEqual(ids([oddOt2]));
		const both = sel({ groups: ['ot2:other', 'ot2:liquid'], devices: ['ot2'] });
		expect(ids(filterMoves(ROWS, both, null))).toEqual(ids([aspirate, oddOt2]));
	});

	it('servos narrow only arm rows: its servo, its goals, or a whole-arm row that is not a fire', () => {
		const got = filterMoves(ROWS, sel({ servos: [3] }), null);
		expect(ids(got)).toEqual(ids([armHold, armPlay, aspirate, oddOt2, hop, pin, stream]));
		expect(ids(filterMoves(ROWS, sel({ servos: [1, 2] }), null))).toEqual(ids([armMove1, armMove2, armPlay, aspirate, oddOt2, hop, pin, stream]));
	});

	it('exact kind wins over the groups', () => {
		expect(ids(filterMoves(ROWS, sel({ groups: ['arm:servo'] }), 'aspirate'))).toEqual(ids([aspirate]));
		expect(filterMoves(ROWS, sel({ devices: ['arm'] }), 'aspirate')).toEqual([]);
	});

	it('all chips of a row off shows nothing', () => {
		expect(filterMoves(ROWS, sel({ devices: [] }), null)).toEqual([]);
		expect(filterMoves(ROWS, sel({ groups: [] }), null)).toEqual([]);
		expect(ids(filterMoves(ROWS, sel({ servos: [] }), null))).toEqual(ids([aspirate, oddOt2, hop, pin, stream]));
		expect(filterMoves(ROWS, sel({ servos: [], devices: ['arm'] }), null)).toEqual([]);
	});
});

describe('buckets', () => {
	const B: MoveBucket[] = [
		{ device: 'arm', kind: 'move', servo: 1, goalKeys: null, count: 10 },
		{ device: 'arm', kind: 'move', servo: 2, goalKeys: null, count: 5 },
		{ device: 'arm', kind: 'hold', servo: null, goalKeys: ['3'], count: 2 },
		{ device: 'ot2', kind: 'aspirate', servo: null, goalKeys: null, count: 40 },
		{ device: 'ot2', kind: 'someNewCommand', servo: null, goalKeys: null, count: 1 }
	];
	it('totals follow the chips', () => {
		expect(countMatching(B, ALL_SELECTED, null)).toBe(58);
		expect(countMatching(B, sel({ servos: [1] }), null)).toBe(51);
		expect(countMatching(B, sel({ groups: ['ot2:other'] }), null)).toBe(1);
		expect(countMatching(B, ALL_SELECTED, 'move')).toBe(15);
	});
	it('Exact Type counts are per device and kind under the chips', () => {
		expect(kindCounts(B, sel({ servos: [2] }))).toEqual([
			{ device: 'arm', kind: 'move', count: 5 },
			{ device: 'ot2', kind: 'aspirate', count: 40 },
			{ device: 'ot2', kind: 'someNewCommand', count: 1 }
		]);
	});
	it('devicesShowing lists devices with any matching row', () => {
		expect([...devicesShowing(B, sel({ devices: ['arm', 'video'] }), null)]).toEqual(['arm']);
	});
});

describe('pages and the horizon', () => {
	const at = (m: number) => `2026-12-10T10:${String(m).padStart(2, '0')}:00.000Z`;
	const a = [row({ kind: 'move', at: at(50) }), row({ kind: 'move', at: at(40) }), row({ kind: 'move', at: at(40) })];
	const o = [row({ device: 'ot2', kind: 'aspirate', at: at(55) }), row({ device: 'ot2', kind: 'aspirate', at: at(10) })];
	const pages: DevicePage[] = [pageOf('arm', a, true), pageOf('ot2', o, false)];

	it('pageOf keeps the oldest at and every id loaded at it', () => {
		expect(pages[0]).toEqual({ device: 'arm', oldestAt: at(40), ids: [a[1]._id, a[2]._id], more: true });
		expect(pageOf('gpio', [], true)).toEqual({ device: 'gpio', oldestAt: null, ids: [], more: false });
	});

	it('the list stops at the newest cursor of a device with more that can show', () => {
		const all = mergeMoves(a, o);
		expect(horizon(pages, new Set(['arm', 'ot2']))).toBe(new Date(at(40)).getTime());
		expect(ids(visibleMoves(all, ALL_SELECTED, null, pages, new Set(['arm', 'ot2'])))).toEqual(ids([o[0], a[0], a[1], a[2]]));
		// Arm off: the OT-2 is fully loaded, so every one of its rows shows.
		expect(ids(visibleMoves(all, sel({ devices: ['ot2'] }), null, pages, new Set(['ot2'])))).toEqual(ids(o));
	});

	it('mergeMoves sorts newest first and keeps each id once', () => {
		expect(ids(mergeMoves([a[0], o[1]], [a[0], o[0]]))).toEqual(ids([o[0], a[0], o[1]]));
	});

	it('mergePages replaces the devices read and ends a device with nothing older', () => {
		const next = mergePages(pages, [{ device: 'arm', oldestAt: null, ids: [], more: false }]);
		expect(next[0]).toEqual({ ...pages[0], more: false });
		expect(next[1]).toBe(pages[1]);
	});
});

describe('Load More cursors', () => {
	const pages: DevicePage[] = [
		{ device: 'arm', oldestAt: '2026-12-10T10:40:00.000Z', ids: ['x1', 'x2'], more: true },
		{ device: 'ot2', oldestAt: '2026-12-10T10:10:00.000Z', ids: ['y1'], more: false },
		{ device: 'gpio', oldestAt: null, ids: [], more: false }
	];

	it('round-trips only the devices with older rows left', () => {
		const c = parseCursors(encodeCursors(pages));
		expect(c).toEqual([{ device: 'arm', at: new Date('2026-12-10T10:40:00.000Z'), ids: ['x1', 'x2'] }]);
	});

	it('drops junk and never throws', () => {
		expect(parseCursors(null)).toEqual([]);
		expect(parseCursors('not json')).toEqual([]);
		expect(parseCursors('{"d":"arm"}')).toEqual([]);
		const raw = JSON.stringify([
			{ d: 'robot', at: '2026-12-10T10:00:00Z', ids: [] },
			{ d: 'arm', at: 'yesterday', ids: [] },
			{ d: 'ot2', at: '2026-12-10T10:00:00Z', ids: ['ok', 7, '', 'x'.repeat(65)] },
			{ d: 'ot2', at: '2026-12-10T09:00:00Z', ids: [] }
		]);
		expect(parseCursors(raw)).toEqual([{ device: 'ot2', at: new Date('2026-12-10T10:00:00Z'), ids: ['ok'] }]);
	});

	it('asks for rows at or before the cursor, minus the ids already loaded at it', () => {
		const at = new Date('2026-12-10T10:40:00.000Z');
		expect(cursorQuery({ device: 'arm', at, ids: ['x1'] })).toEqual({ at: { $lte: at }, _id: { $nin: ['x1'] } });
		expect(cursorQuery({ device: 'arm', at, ids: [] })).toEqual({ at: { $lt: at } });
	});

	it('parseCap reads the Newest box', () => {
		expect(parseCap(null)).toBe(100);
		expect(parseCap('all')).toBe('all');
		expect(parseCap('250')).toBe(250);
		expect(parseCap('0')).toBe(100);
		expect(parseCap('99999')).toBe(5000);
	});
});

describe('Auto Load More', () => {
	const base = { shown: 12, want: 100 as number | 'all', canLoadMore: true, loading: false, error: false, runs: 0, before: null as number | null };

	it('loads when the list shows fewer rows than the Newest number', () => {
		expect(shouldAutoLoad(base)).toBe(true);
	});

	it('stops at the Newest number, on All, and when nothing older is left', () => {
		expect(shouldAutoLoad({ ...base, shown: 100 })).toBe(false);
		expect(shouldAutoLoad({ ...base, shown: 140 })).toBe(false);
		expect(shouldAutoLoad({ ...base, want: 'all' })).toBe(false);
		expect(shouldAutoLoad({ ...base, canLoadMore: false })).toBe(false);
	});

	it('waits for a fetch in flight and never retries an error', () => {
		expect(shouldAutoLoad({ ...base, loading: true })).toBe(false);
		expect(shouldAutoLoad({ ...base, error: true })).toBe(false);
	});

	it('stops after a fetch that added no shown rows', () => {
		expect(shouldAutoLoad({ ...base, runs: 1, before: 12 })).toBe(false);
		expect(shouldAutoLoad({ ...base, shown: 30, runs: 1, before: 12 })).toBe(true);
	});

	it('caps automatic fetches per filter change', () => {
		expect(shouldAutoLoad({ ...base, shown: 50, runs: AUTO_MORE_MAX - 1, before: 40 })).toBe(true);
		expect(shouldAutoLoad({ ...base, shown: 50, runs: AUTO_MORE_MAX, before: 40 })).toBe(false);
	});
});

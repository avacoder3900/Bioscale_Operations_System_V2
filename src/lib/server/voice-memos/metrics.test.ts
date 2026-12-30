import { describe, expect, it } from 'vitest';
import { weekMetrics, weekOf, counts } from './metrics';
import { isLocalDatabase } from './pipeline';

const jacob = { _id: 'u1', username: 'jacob' };
const ale = { _id: 'u2', username: 'alejandro' };
// Week of Monday 2026-12-28 (US Central). 18:00Z = noon in the lab.
const at = (day: string, hourZ = 18) => `${day}T${String(hourZ).padStart(2, '0')}:00:00Z`;
const memo = (over: any) => ({ kind: 'spike', speaker: jacob, recordedAt: at('2026-12-29'), wordCount: 30, durationSec: null, tasksCreated: 0, createdTaskIds: [], ...over });

describe('weekMetrics', () => {
	it('adds up notes, words, minutes, tasks and EOD days per person', () => {
		const rows = weekMetrics(
			[
				memo({ _id: 'a', wordCount: 300, tasksCreated: 2, createdTaskIds: ['t1', 't2'] }),
				memo({ _id: 'b', kind: 'eod', wordCount: 150, recordedAt: at('2026-12-28') }),
				memo({ _id: 'c', kind: 'eod', wordCount: 60, recordedAt: at('2026-12-28', 23) }), // same lab day
				memo({ _id: 'd', kind: 'meeting', durationSec: 90, wordCount: 10, recordedAt: at('2026-12-30') }),
				memo({ _id: 'e', kind: 'eod', speaker: ale, wordCount: 40, recordedAt: at('2026-12-31') })
			],
			'2026-12-28',
			new Set(['t2'])
		);
		expect(rows.map((r) => r.username)).toEqual(['alejandro', 'jacob']);
		const j = rows[1];
		expect(j).toMatchObject({
			notes: 4,
			words: 520,
			tasksCreated: 2,
			eodDays: 1,
			byKind: { spike: 1, meeting: 1, eod: 2 },
			kept: 1,
			short: 1,
			minutesEstimated: true,
			medianWords: 105
		});
		// 300/150 + 150/150 + 60/150 + 90 s = 2 + 1 + 0.4 + 1.5
		expect(j.minutes).toBe(4.9);
		expect(j.memoIds).toEqual(['a', 'b', 'c', 'd']);
		expect(rows[0]).toMatchObject({ notes: 1, eodDays: 1 });
	});

	it('a note with a duration contributes exactly that, with no estimate flag', () => {
		const [r] = weekMetrics([memo({ durationSec: 90, wordCount: 500 })], '2026-12-28');
		expect(r.minutes).toBe(1.5);
		expect(r.minutesEstimated).toBe(false);
	});

	it('leaves out unsorted, experiment, deleted, needs-a-person and service-user notes', () => {
		const rows = weekMetrics(
			[
				memo({ kind: 'unsorted' }),
				memo({ kind: 'experiment' }),
				memo({ sourceDeletedAt: at('2026-12-29') }),
				memo({ needsPerson: true }),
				memo({ speaker: { _id: 'svc', username: 'voicenotes' } })
			],
			'2026-12-28'
		);
		expect(rows).toEqual([]);
		expect(counts(memo({}))).toBe(true);
	});

	it('uses the lab day with the 4 a.m. cutoff, Monday to Sunday', () => {
		const rows = weekMetrics(
			[
				memo({ _id: 'late-sunday', recordedAt: '2027-01-04T08:30:00Z' }), // 2:30 a.m. Monday Central → still Sunday Jan 3
				memo({ _id: 'next-week', recordedAt: '2027-01-04T18:00:00Z' }),
				memo({ _id: 'last-week', recordedAt: '2026-12-27T18:00:00Z' })
			],
			'2026-12-28'
		);
		expect(rows[0].memoIds).toEqual(['late-sunday']);
	});

	it('an EOD at the weekend is a note but not an EOD day', () => {
		const [r] = weekMetrics([memo({ kind: 'eod', recordedAt: at('2027-01-02') })], '2026-12-28');
		expect(r).toMatchObject({ notes: 1, eodDays: 0 });
	});

	it('shows repeated transcripts as duplicates, and counts words on read for old memos', () => {
		const [r] = weekMetrics(
			[memo({ transcript: 'Same words here', wordCount: undefined }), memo({ transcript: 'same words here ', wordCount: undefined })],
			'2026-12-28'
		);
		expect(r).toMatchObject({ notes: 2, duplicates: 1, words: 6, short: 2 });
	});

	it('weekOf gives the Monday', () => {
		expect(weekOf('2026-12-31')).toBe('2026-12-28');
		expect(weekOf('2027-01-03')).toBe('2026-12-28');
		expect(weekOf('nonsense', new Date('2026-12-29T18:00:00Z'))).toBe('2026-12-28');
	});
});

describe('isLocalDatabase (the simulate endpoint refuses anything else)', () => {
	it('accepts only this machine', () => {
		expect(isLocalDatabase('mongodb://127.0.0.1:27017/bims_dev')).toBe(true);
		expect(isLocalDatabase('mongodb://localhost/bims_dev')).toBe(true);
		expect(isLocalDatabase('mongodb://user:p%40ss@localhost:27017/bims_dev?x=1')).toBe(true);
		expect(isLocalDatabase('mongodb+srv://cluster0.abc.mongodb.net/bims')).toBe(false);
		expect(isLocalDatabase('mongodb://localhost:27017,db.example.com:27017/bims')).toBe(false);
		expect(isLocalDatabase('mongodb://localhost.evil.com/bims')).toBe(false);
		expect(isLocalDatabase('mongodb://evil.com/?host=@localhost')).toBe(false);
		expect(isLocalDatabase('')).toBe(false);
		expect(isLocalDatabase('not a uri')).toBe(false);
	});
});

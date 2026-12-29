import { describe, expect, it } from 'vitest';
import { backfillPatch } from './backfill';

describe('backfillPatch (hub PRD 06 §10 step 1)', () => {
	it('an old memo gets its word count and a skipped effect, and nothing starts', () => {
		expect(backfillPatch({ kind: 'eod', matchedBy: 'title', transcript: '  EOD.  Re-fit   358. ' })).toEqual({
			wordCount: 3,
			'effects.status': 'skipped',
			'effects.kind': 'eod',
			'effects.attempts': 0,
			createdTaskIds: [],
			tasksCreated: 0,
			needsPerson: false,
			staleAfterEffects: false
		});
	});

	it('an empty transcript counts zero words', () => {
		expect(backfillPatch({ kind: 'experiment', transcript: null })).toMatchObject({ wordCount: 0, 'effects.kind': 'experiment' });
	});

	it('a memo with no kind, or one the model does not know, becomes unsorted', () => {
		expect(backfillPatch({ transcript: 'a b' })).toMatchObject({ kind: 'unsorted', matchedBy: 'none', 'effects.kind': 'unsorted' });
		expect(backfillPatch({ kind: 'plan', transcript: 'a b' })).toMatchObject({ kind: 'unsorted', matchedBy: 'none' });
	});

	it('never replaces a value that is there; a complete memo is left alone', () => {
		const done = { kind: 'spike', matchedBy: 'title', transcript: 'one two', wordCount: 7, effects: { status: 'ok', kind: 'spike' }, createdTaskIds: ['t1'], tasksCreated: 1, needsPerson: true, staleAfterEffects: true };
		expect(backfillPatch(done)).toBeNull();
		expect(backfillPatch({ ...done, tasksCreated: null })).toEqual({ tasksCreated: 1 });
	});
});

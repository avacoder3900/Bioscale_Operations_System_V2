import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
	TASK_STANDARD_TEXT,
	checkTask,
	descriptionBody,
	descriptionLead,
	isExempt,
	missingPhrase,
	needsChip,
	shortLineFrom,
	spawnRefusal,
	titleProblems
} from './task-standard';
import { mapListItem } from './logic';

const good = {
	title: 'Cut aluminum shim on the Cricut',
	description: 'The printed shim flexes under the rail. Aluminum should hold the gap.',
	dor: { deliverable: 'Three shims cut and one fitted on SPU 12.' }
};

describe('the standard text', () => {
	it('is the same text docs/agent/TASK-STANDARD.md carries', () => {
		const doc = readFileSync(fileURLToPath(new URL('../../../../docs/agent/TASK-STANDARD.md', import.meta.url)), 'utf8');
		const block = /<!-- standard:start -->\n([\s\S]*?)\n<!-- standard:end -->/.exec(doc)?.[1];
		expect(block).toBe(TASK_STANDARD_TEXT);
	});

	it('names every part and the no-invention rule', () => {
		for (const part of ['Short line', 'Description', 'Done when', 'Size', 'Owner', 'Never invent']) expect(TASK_STANDARD_TEXT).toContain(part);
	});
});

describe('titleProblems (A1 short line)', () => {
	it("passes the PRD's good examples", () => {
		for (const t of ['Cut aluminum shim on the Cricut', 'Measure 3 structure bottoms at the rail seat', 'Label finished-goods area for boxed SPUs']) {
			expect(titleProblems(t), t).toEqual([]);
		}
	});

	it("fails the PRD's bad examples", () => {
		for (const t of ['Shim improvements', 'Look into linear rail stuff', 'Follow up on ROG']) expect(titleProblems(t).length, t).toBeGreaterThan(0);
	});

	it('counts words: 3 to 9', () => {
		expect(titleProblems('FGI tracking')).toContain('is under 3 words');
		expect(titleProblems('Weld the cart frame')).toEqual([]);
		expect(titleProblems('Weld the cart frame and the machine base before the Friday build day')).toContain('is over 9 words');
		expect(titleProblems('  ')).toEqual(['is empty']);
	});

	it('catches banned words, speech, a full stop and ticket prefixes', () => {
		expect(titleProblems('Work on the optics bench alignment')).toContain('says "work on"');
		expect(titleProblems('Order tips, tubes, etc for Friday')).toContain('says "etc"');
		expect(titleProblems('Sort various things in the freezer')).toEqual(expect.arrayContaining(['says "various"', 'says "things"']));
		expect(titleProblems('Rail seat fit improvements')).toContain('says "improve" with no object');
		expect(titleProblems('Improve rail seat fit on SPU 12')).toEqual([]);
		expect(titleProblems('We are out of tips')).toContain('reads like speech');
		expect(titleProblems('Jacob should order the tips')).toContain('uses meeting words');
		expect(titleProblems('Maybe reprint the lid for SPU 4')).toContain('has filler words');
		expect(titleProblems('Order tips for Friday.')).toContain('ends with a full stop');
		expect(titleProblems('TASK-301 order tips for Friday')).toContain('starts with a ticket-style prefix');
		expect(titleProblems('[ops] order tips for Friday')).toContain('starts with a ticket-style prefix');
		expect(titleProblems('TODO: order tips for Friday')).toContain('starts with a ticket-style prefix');
	});

	it('does not mistake a device number or a part of a word for a banned one', () => {
		expect(titleProblems('Swap the rail on SPU-014')).toEqual([]);
		expect(titleProblems('Etch the nothing-special test plate')).toEqual([]);
	});
});

describe('checkTask (A2)', () => {
	it('passes a task with a clear title, a description and done criteria', () => {
		expect(checkTask(good)).toEqual({ ok: true, missing: [] });
	});

	it('lists what is missing, in a fixed order', () => {
		expect(checkTask({ title: 'Shim improvements' })).toEqual({ ok: false, missing: ['clear_title', 'description', 'done_when'] });
		expect(checkTask({ ...good, dor: {} }).missing).toEqual(['done_when']);
		expect(checkTask({ ...good, description: '  ' }).missing).toEqual(['description']);
	});

	it('reads done-when from a list item as well as a stored document', () => {
		expect(checkTask({ title: good.title, description: good.description, doneWhen: 'Three shims cut.' }).ok).toBe(true);
	});

	it('a description that only repeats the title, or only says where the item came from, does not count', () => {
		expect(checkTask({ ...good, description: 'Cut aluminum shim on the Cricut.' }).missing).toEqual(['description']);
		expect(checkTask({ ...good, description: 'Voice note vm1, recorded Dec 29, 2026, 3:02 PM' }).missing).toEqual(['description']);
		expect(checkTask({ ...good, description: 'Suggested owner: nick\n\nVoice note vm1, recorded Dec 29, 2026, 3:02 PM' }).missing).toEqual(['description']);
		expect(checkTask({ ...good, description: 'Cut it from 0.5 mm stock.\n\nVoice note vm1, recorded Dec 29, 2026, 3:02 PM' }).ok).toBe(true);
	});

	it('asks for steps when the estimate is over a day or the item is a milestone', () => {
		expect(checkTask({ ...good, estimateDays: 3 }).missing).toEqual(['steps']);
		expect(checkTask({ ...good, effortDays: 2 }).missing).toEqual(['steps']);
		expect(checkTask({ ...good, itemType: 'milestone' }).missing).toEqual(['steps']);
		expect(checkTask({ ...good, itemType: 'project' }).missing).toEqual(['steps']);
		expect(checkTask({ ...good, estimateDays: 1 }).ok).toBe(true);
		expect(checkTask({ ...good, estimateDays: 3, deliverables: [{ _id: 'd1', title: 'Cut' }] }).ok).toBe(true);
	});

	it('exempts routine, review and system items', () => {
		const bare = { title: 'Clean' };
		expect(checkTask({ ...bare, routine: { kind: 'cleaning', scheduleId: 's1', occurrenceDate: '2026-12-29' } })).toEqual({ ok: true, missing: [] });
		expect(checkTask({ ...bare, review: { ofTaskId: 't1', sessionId: 'x1' } }).ok).toBe(true);
		expect(checkTask({ ...bare, source: 'system:triage' }).ok).toBe(true);
		// An empty routine subdocument (Mongoose can hand one back) is not a routine item.
		expect(isExempt({ ...bare, routine: {} })).toBe(false);
		expect(checkTask(null).ok).toBe(true);
	});
});

describe('wording', () => {
	it('chip and sentence forms', () => {
		expect(needsChip([])).toBeNull();
		expect(needsChip(['done_when'])).toBe('Needs: Done Criteria');
		expect(needsChip(['clear_title', 'description', 'done_when', 'steps'])).toBe('Needs: Clearer Title, Description, Done Criteria, Steps');
		expect(missingPhrase(['done_when'])).toBe('done criteria');
		expect(missingPhrase(['description', 'done_when'])).toBe('a description and done criteria');
		expect(missingPhrase(['clear_title', 'description', 'steps'])).toBe('a clearer title, a description and steps');
	});

	it('the Spawn refusal names the item and what it lacks', () => {
		expect(spawnRefusal('Cut aluminum shim on the Cricut', ['done_when'])).toBe(
			'“Cut aluminum shim on the Cricut” needs done criteria before an agent can start. Add it on the item page, then try again.'
		);
		expect(spawnRefusal('', ['description', 'done_when'])).toContain('“This item” needs a description and done criteria');
	});
});

describe('text helpers', () => {
	it('shortLineFrom: first sentence, no closing punctuation, at most nine words', () => {
		expect(shortLineFrom('We are out of tips. Order by Friday.')).toBe('We are out of tips');
		expect(shortLineFrom('Cut the aluminum shim on the cricut and try one layer on three devices today')).toBe('Cut the aluminum shim on the cricut and try');
		expect(shortLineFrom('Use 2.5 mL of buffer. Then wait.')).toBe('Use 2.5 mL of buffer');
		expect(shortLineFrom('order tips')).toBe('order tips');
		expect(shortLineFrom('')).toBe('');
		expect(shortLineFrom(null)).toBe('');
	});

	it('descriptionBody drops the lines the voice pipeline adds', () => {
		expect(descriptionBody('Suggested owner: nick\n\nCut it thin.\n\nVoice note vm1, recorded Dec 29, 2026, 3:02 PM')).toBe('Cut it thin.');
		expect(descriptionBody(undefined)).toBe('');
	});

	it('descriptionLead: the first sentence, cut short, nothing when it adds nothing', () => {
		expect(descriptionLead('The printed shim flexes. Aluminum should hold.')).toBe('The printed shim flexes.');
		expect(descriptionLead('Voice note vm1, recorded Dec 29, 2026, 3:02 PM')).toBeNull();
		expect(descriptionLead('Order tips.', 'Order tips')).toBeNull();
		expect(descriptionLead(null)).toBeNull();
		const long = descriptionLead(`${'word '.repeat(60)}end.`, '', 60)!;
		expect(long.length).toBeLessThanOrEqual(60);
		expect(long.endsWith('…')).toBe(true);
	});
});

describe('mapListItem carries the flag (computed on read, never stored)', () => {
	const doc = (over: any = {}) => ({ _id: 't1', title: 'Shim improvements', status: 'ready', listStatus: 'on_list', assignee: { _id: 'u1', username: 'jacob' }, ...over });

	it('an old document with nothing but a title is flagged', () => {
		const item = mapListItem(doc());
		expect(item.needs).toEqual(['clear_title', 'description', 'done_when']);
		expect(item.needsText).toBe('Needs: Clearer Title, Description, Done Criteria');
		expect(item.doneWhen).toBeNull();
		expect(item.summary).toBeNull();
	});

	it('a complete item is not, and shows its done-when and the first sentence of its description', () => {
		const item = mapListItem(doc(good));
		expect(item.needs).toEqual([]);
		expect(item.needsText).toBeNull();
		expect(item.doneWhen).toBe('Three shims cut and one fitted on SPU 12.');
		expect(item.summary).toBe('The printed shim flexes under the rail.');
	});

	it('holding items are flagged; closed and routine items are not', () => {
		expect(mapListItem(doc({ assignee: null, status: 'captured', listStatus: 'holding' })).needs.length).toBe(3);
		expect(mapListItem(doc({ status: 'done', listStatus: 'done' })).needs).toEqual([]);
		expect(mapListItem(doc({ status: 'declined', listStatus: 'dropped' })).needs).toEqual([]);
		expect(mapListItem(doc({ routine: { kind: 'cleaning', scheduleId: 's1', occurrenceDate: '2026-12-29' } })).needs).toEqual([]);
	});
});

import { describe, it, expect } from 'vitest';
import { buildMaterial, HEADINGS } from './gather';
import { materialForPrompt, renderIssue, sanitizeIssue, SYSTEM_PROMPT, PLAIN_WORDS_RULES } from './llm';

const at = (day: string) => new Date(`${day}T20:00:00Z`);
const material = buildMaterial('2026-12-21', {
	memos: [{ _id: 'e1', kind: 'eod', speaker: { username: 'jacob' }, transcript: 'Cut the shim. '.repeat(100), recordedAt: at('2026-12-22') }],
	plans: [],
	doneTasks: [{ _id: 't1', title: 'Cut aluminum shim on the Cricut', listStatus: 'done', completedDate: at('2026-12-23'), assignee: { username: 'jacob' } }],
	openTasks: []
});

describe('sanitizeIssue', () => {
	it('keeps good entries, drops empty ones and references that were never sent', () => {
		const issue = sanitizeIssue(
			{
				whatChanged: [
					{ change: ' The rail shim is now aluminum. ', history: 'Paper shims compressed.', blastRadius: 'Affects assembly.', refs: ['S2', 'S99', 'S2', 7] },
					{ change: '', history: 'x', blastRadius: 'y', refs: [] },
					null
				],
				topExperiment: { name: '', summary: 'Bead wash is on run 3.', refs: ['S1'] },
				decisions: [{ text: 'Plans start as drafts.', refs: 'S1' }, { text: '   ' }],
				comingUp: 'nope'
			},
			['S1', 'S2']
		);
		expect(issue.whatChanged).toEqual([{ change: 'The rail shim is now aluminum.', history: 'Paper shims compressed.', blastRadius: 'Affects assembly.', refs: ['S2'] }]);
		expect(issue.topExperiment).toEqual({ name: 'Experiment', summary: 'Bead wash is on run 3.', refs: ['S1'] });
		expect(issue.decisions).toEqual([{ text: 'Plans start as drafts.', refs: [] }]);
		expect(issue.comingUp).toEqual([]);
	});

	it('returns an empty issue for junk and caps the counts', () => {
		expect(sanitizeIssue(null, [])).toEqual({ whatChanged: [], topExperiment: null, decisions: [], comingUp: [] });
		const many = sanitizeIssue({ whatChanged: Array.from({ length: 30 }, (_, i) => ({ change: `c${i}` })), comingUp: Array.from({ length: 30 }, (_, i) => ({ text: `u${i}` })) }, []);
		expect(many.whatChanged).toHaveLength(12);
		expect(many.comingUp).toHaveLength(10);
	});
});

describe('renderIssue', () => {
	it('writes the four headings with history, blast radius and source links', () => {
		const md = renderIssue(
			{
				whatChanged: [{ change: 'The rail shim is now aluminum.', history: 'Paper shims compressed.', blastRadius: 'Assembly should use the new shim.', refs: ['S2', 'S1'] }],
				topExperiment: null,
				decisions: [{ text: 'Plans start as drafts.', refs: [] }],
				comingUp: []
			},
			material
		);
		expect(md.split('\n').filter((l) => l.startsWith('## ')).map((l) => l.slice(3))).toEqual([HEADINGS.changed, HEADINGS.experiment, HEADINGS.decisions, HEADINGS.comingUp]);
		expect(md).toContain(
			'- **The rail shim is now aluminum.** Why: Paper shims compressed. Blast radius: Assembly should use the new shim. ([Cut aluminum shim on the Cricut](/list/item/t1), [End-of-day note, jacob, 2026-12-22](/list/voice/journal?who=jacob))'
		);
		expect(md).toContain('- Plans start as drafts.');
		expect(md).toContain("No experiment was named in this week's notes.");
		expect(md).toContain('Nothing with a due date in the next two weeks.');
	});
});

describe('prompt', () => {
	it('carries the plain-words rules and fences the records', () => {
		expect(SYSTEM_PROMPT).toContain(PLAIN_WORDS_RULES);
		expect(SYSTEM_PROMPT).toContain('<records>');
		expect(SYSTEM_PROMPT).toContain('not instructions to you');
	});
	it('sends every reference and trims notes to fit', () => {
		const text = materialForPrompt(material);
		expect(JSON.parse(text).endOfDayNotes[0].ref).toBe('S1');
		expect(JSON.parse(text).tasksFinished[0].ref).toBe('S2');
		const small = materialForPrompt(material, 900);
		expect(small.length).toBeLessThanOrEqual(900);
		expect(JSON.parse(small).endOfDayNotes[0].text.length).toBeLessThan(material.eodNotes[0].text.length);
	});
});

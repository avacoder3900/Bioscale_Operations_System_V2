import { describe, it, expect } from 'vitest';
import { buildMaterial, counts, fallbackMarkdown, hrefFor, isEmpty, issueTitle, sourceLinks, weekRange, HEADINGS, LIMITS } from './gather';
import { renderDigestMarkdown } from '../voice-memos/markdown';
import { materialForPrompt } from './llm';

// Week under test: Monday 2026-12-21 to Sunday 2026-12-27 (lab time, US Central).
const at = (day: string, hourUtc = 20) => new Date(`${day}T${String(hourUtc).padStart(2, '0')}:00:00Z`);
const memo = (o: Record<string, unknown>) => ({ _id: 'm1', kind: 'eod', speaker: { _id: 'u1', username: 'jacob' }, title: 'JQ EOD', transcript: 'Cut the aluminum shim. One layer fits three devices.', recordedAt: at('2026-12-22'), ...o });
const task = (o: Record<string, unknown>) => ({ _id: 't1', title: 'Cut aluminum shim on the Cricut', listStatus: 'done', status: 'done', completedDate: at('2026-12-23'), assignee: { _id: 'u1', username: 'jacob' }, ...o });
const empty = { memos: [], plans: [], doneTasks: [], openTasks: [] };

describe('weekRange', () => {
	it('gives Monday and Sunday for any day of the week', () => {
		expect(weekRange('2026-12-25')).toEqual({ week: '2026-12-21', weekEnd: '2026-12-27' });
		expect(weekRange('2026-12-27')).toEqual({ week: '2026-12-21', weekEnd: '2026-12-27' });
		expect(weekRange('2026-12-28')).toEqual({ week: '2026-12-28', weekEnd: '2027-01-03' });
	});
});

describe('buildMaterial', () => {
	it('keeps end-of-day notes inside the week and drops deleted, empty and out-of-week ones', () => {
		const m = buildMaterial('2026-12-25', {
			...empty,
			memos: [
				memo({ _id: 'in' }),
				memo({ _id: 'before', recordedAt: at('2026-12-20') }),
				memo({ _id: 'after', recordedAt: at('2026-12-28', 20) }),
				memo({ _id: 'deleted', sourceDeletedAt: new Date() }),
				memo({ _id: 'blank', transcript: '   ' }),
				memo({ _id: 'spike', kind: 'spike' }),
				memo({ _id: 'unsorted', kind: 'unsorted' })
			]
		});
		expect(m.eodNotes.map((n) => n.ref)).toEqual(['S1']);
		expect(m.sources).toEqual([{ ref: 'S1', kind: 'eod', id: 'in', label: 'End-of-day note, jacob, 2026-12-22', href: '/list/voice/journal?who=jacob' }]);
	});

	it('uses the lab day with its 4 a.m. cutoff at the edges of the week', () => {
		// Monday 2026-12-28 02:00 Central (08:00 UTC) still belongs to Sunday the 27th.
		const late = buildMaterial('2026-12-21', { ...empty, memos: [memo({ _id: 'late', recordedAt: at('2026-12-28', 8) })] });
		expect(late.eodNotes.map((n) => n.day)).toEqual(['2026-12-27']);
		// Monday 2026-12-21 02:00 Central belongs to the week before.
		const early = buildMaterial('2026-12-21', { ...empty, memos: [memo({ _id: 'early', recordedAt: at('2026-12-21', 8) })] });
		expect(early.eodNotes).toEqual([]);
	});

	it('names no speaker for a note filed under the shared account', () => {
		const m = buildMaterial('2026-12-21', { ...empty, memos: [memo({ needsPerson: true, speaker: { _id: 's', username: 'voicenotes' } })] });
		expect(m.eodNotes[0].speaker).toBeNull();
		expect(m.sources[0].href).toBe('/list/voice');
	});

	it('trims a long note', () => {
		const m = buildMaterial('2026-12-21', { ...empty, memos: [memo({ transcript: 'word '.repeat(2000) })] });
		expect(m.eodNotes[0].text.length).toBeLessThanOrEqual(LIMITS.noteChars + 1);
		expect(m.eodNotes[0].text.endsWith('…')).toBe(true);
	});

	it('reads meeting decisions when they are there and skips a meeting without them', () => {
		const m = buildMaterial('2026-12-21', {
			...empty,
			memos: [
				memo({ _id: 'mtg1', kind: 'meeting', title: 'JQ meeting task system', restTitle: 'task system', parts: { decisions: ['A task is a short line plus a description.', '  ', 42], openQuestions: ['Is email an input?'] } }),
				memo({ _id: 'mtg2', kind: 'meeting', title: 'JQ meeting ops' }),
				memo({ _id: 'mtg3', kind: 'meeting', parts: { decisions: 'not a list' } }),
				memo({ _id: 'mtg4', kind: 'meeting', parts: null })
			]
		});
		expect(m.decisions).toEqual([{ ref: 'S1', text: 'A task is a short line plus a description.', meeting: 'task system', day: '2026-12-22' }]);
		expect(m.openQuestions).toEqual([{ ref: 'S1', text: 'Is email an input?', meeting: 'task system' }]);
		expect(m.sources.map((s) => s.id)).toEqual(['mtg1']);
		expect(m.eodNotes).toEqual([]);
	});

	it('takes finalized plans only, by the day they were finalized', () => {
		const m = buildMaterial('2026-12-21', {
			...empty,
			plans: [
				{ _id: 'p1', title: 'Workstation cleaning', status: 'active', createdAt: at('2026-12-10'), finalizedAt: at('2026-12-23'), finalizedBy: 'jacob', goal: 'Every bench clean daily', steps: [{ title: 'Label benches' }, { title: '' }, null] },
				{ _id: 'p2', title: 'Draft plan', status: 'draft', createdAt: at('2026-12-22') },
				{ _id: 'p3', title: 'Old plan', status: 'superseded', createdAt: at('2026-12-22') },
				{ _id: 'p4', title: 'Filed plan', version: 'v2', status: 'active', createdAt: at('2026-12-24'), authoredBy: 'alejandro' },
				{ _id: 'p5', title: 'Finalized later', status: 'active', createdAt: at('2026-12-22'), finalizedAt: at('2026-12-30') }
			]
		});
		expect(m.plans.map((p) => [p.title, p.by, p.day, p.goal, p.steps])).toEqual([
			['Workstation cleaning', 'jacob', '2026-12-23', 'Every bench clean daily', ['Label benches']],
			['Filed plan', 'alejandro', '2026-12-24', null, []]
		]);
		expect(m.sources.map((s) => [s.label, s.href])).toEqual([
			['Plan: Workstation cleaning', '/list/plans/p1'],
			['Plan: Filed plan (v2)', '/list/plans/p4']
		]);
	});

	it('takes tasks finished in the week, without routine or review items', () => {
		const m = buildMaterial('2026-12-21', {
			...empty,
			doneTasks: [
				task({ _id: 't1', trackingNumber: 'TASK-301', description: 'The shim  stops the rail rocking.', dor: { deliverable: 'One layer fits three devices' }, project: 'rails' }),
				task({ _id: 't2', completedDate: at('2026-12-15') }),
				task({ _id: 't3', routine: { kind: 'cleaning', scheduleId: 's1', occurrenceDate: '2026-12-22' } }),
				task({ _id: 't4', review: { ofTaskId: 't1' } }),
				task({ _id: 't5', listStatus: 'doing', status: 'wip' }),
				task({ _id: 't6', listStatus: undefined, status: 'done', completedDate: undefined, statusChangedAt: at('2026-12-24'), assignee: null, title: 'Legacy done task' })
			]
		});
		expect(m.doneTasks).toEqual([
			{ ref: 'S1', title: 'Cut aluminum shim on the Cricut', description: 'The shim stops the rail rocking.', doneWhen: 'One layer fits three devices', owner: 'jacob', project: 'rails', day: '2026-12-23' },
			{ ref: 'S2', title: 'Legacy done task', description: null, doneWhen: null, owner: null, project: null, day: '2026-12-24' }
		]);
		expect(m.sources[0]).toEqual({ ref: 'S1', kind: 'task', id: 't1', label: 'TASK-301 Cut aluminum shim on the Cricut', href: '/list/item/t1' });
	});

	it('lists open tasks due from the week through two weeks after it, soonest first', () => {
		const open = (o: Record<string, unknown>) => task({ listStatus: 'on_list', status: 'ready', completedDate: undefined, ...o });
		const m = buildMaterial('2026-12-21', {
			...empty,
			openTasks: [
				open({ _id: 'far', title: 'Far', dueDate: at('2027-02-01') }),
				open({ _id: 'b', title: 'Second', dueDate: at('2027-01-08') }),
				open({ _id: 'a', title: 'First', dueDate: at('2026-12-29') }),
				open({ _id: 'none', title: 'No date' }),
				open({ _id: 'done', title: 'Done', listStatus: 'done', status: 'done', dueDate: at('2026-12-29') }),
				open({ _id: 'old', title: 'Overdue long ago', dueDate: at('2026-11-01') })
			]
		});
		expect(m.comingUp.map((t) => [t.title, t.dueDate])).toEqual([['First', '2026-12-29'], ['Second', '2027-01-08']]);
	});

	it('ranks experiments by the number of notes, and falls back to an experiment task in progress', () => {
		const exp = (id: string, ref: string, day: string) => memo({ _id: id, kind: 'experiment', experimentRef: ref, recordedAt: at(day), transcript: `Note ${id}.` });
		const m = buildMaterial('2026-12-21', { ...empty, memos: [exp('a', '358', '2026-12-21'), exp('b', '360', '2026-12-22'), exp('c', '360', '2026-12-23')] });
		expect(m.experiments.map((e) => [e.name, e.notes, e.text])).toEqual([['360', 2, 'Note b. Note c.'], ['358', 1, 'Note a.']]);
		expect(m.experimentTasks).toEqual([]);

		const open = (o: Record<string, unknown>) => task({ listStatus: 'doing', status: 'wip', completedDate: undefined, ...o });
		const none = buildMaterial('2026-12-21', {
			...empty,
			openTasks: [
				open({ _id: 'x', title: 'Run experiment 361 bead wash', listPriority: 40 }),
				open({ _id: 'y', title: 'Wax temperature sweep', tags: ['exp-362'], listPriority: 90 }),
				open({ _id: 'z', title: 'Order tips' }),
				open({ _id: 'w', title: 'Plan experiment 363', listStatus: 'on_list', status: 'ready' })
			]
		});
		expect(none.experimentTasks.map((t) => t.title)).toEqual(['Wax temperature sweep', 'Run experiment 361 bead wash']);
	});

	it('gives every item a source and numbers them in order', () => {
		const m = buildMaterial('2026-12-21', { memos: [memo({})], plans: [{ _id: 'p', title: 'P', status: 'active', createdAt: at('2026-12-22') }], doneTasks: [task({})], openTasks: [] });
		expect(m.sources.map((s) => s.ref)).toEqual(['S1', 'S2', 'S3']);
		expect(counts(m)).toEqual({ eodNotes: 1, plans: 1, decisions: 0, openQuestions: 0, doneTasks: 1, experiments: 0, comingUp: 0 });
		expect(isEmpty(m)).toBe(false);
		expect(isEmpty(buildMaterial('2026-12-21', empty))).toBe(true);
	});

	it('survives missing arrays and odd documents', () => {
		const m = buildMaterial('2026-12-21', { memos: [null, {}, { kind: 'eod', recordedAt: 'not a date' }], plans: [null], doneTasks: [null, { title: '' }], openTasks: undefined } as any);
		expect(isEmpty(m)).toBe(true);
		expect(m.sources).toEqual([]);
	});
});

describe('fallbackMarkdown', () => {
	const full = buildMaterial('2026-12-21', {
		memos: [
			memo({ _id: 'e1' }),
			memo({ _id: 'mtg', kind: 'meeting', restTitle: 'task [system]', parts: { decisions: ['Plans start as drafts.'], openQuestions: ['Which bench is the chemistry bench?'] } }),
			memo({ _id: 'x1', kind: 'experiment', experimentRef: '360', transcript: 'Bead wash looked clean.' })
		],
		plans: [{ _id: 'p1', title: 'Workstation cleaning', status: 'active', createdAt: at('2026-12-23'), goal: 'Every bench clean daily', steps: [{ title: 'Label benches' }] }],
		doneTasks: [task({ trackingNumber: 'TASK-301', description: 'The shim stops the rail rocking.' })],
		openTasks: [task({ _id: 't9', title: 'Measure 3 structure bottoms', listStatus: 'on_list', status: 'ready', completedDate: undefined, dueDate: at('2026-12-30') })]
	});

	it('has the four headings in order', () => {
		const md = fallbackMarkdown(full);
		const heads = md.split('\n').filter((l) => l.startsWith('## ')).map((l) => l.slice(3));
		expect(heads).toEqual([HEADINGS.changed, HEADINGS.experiment, HEADINGS.decisions, HEADINGS.comingUp]);
	});

	it('lists the raw items under each heading with a link to the source', () => {
		const md = fallbackMarkdown(full, 'no summary was written');
		expect(md).toContain('(no summary was written)');
		expect(md).toContain('- **Cut aluminum shim on the Cricut**, jacob, Wed, Dec 23. The shim stops the rail rocking. ([TASK-301 Cut aluminum shim on the Cricut](/list/item/t1))');
		expect(md).toContain('- **Workstation cleaning**, Wed, Dec 23. Every bench clean daily. Steps: Label benches. ([Plan: Workstation cleaning](/list/plans/p1))');
		expect(md).toContain('- **jacob, Tue, Dec 22:** Cut the aluminum shim. One layer fits three devices. ([End-of-day note, jacob, 2026-12-22](/list/voice/journal?who=jacob))');
		expect(md).toContain('**Experiment 360**: 1 note this week from jacob.');
		expect(md).toContain('- Plans start as drafts. ([Meeting: task system, 2026-12-22](/list/voice))');
		expect(md).toContain('- **Measure 3 structure bottoms**, jacob, due Wed, Dec 30.');
		expect(md).toContain('- Open question: Which bench is the chemistry bench?');
	});

	it('renders through the site renderer with working links and no raw brackets', () => {
		const html = renderDigestMarkdown(fallbackMarkdown(full));
		expect(html).toContain('<a href="/list/item/t1" class="md-link">TASK-301 Cut aluminum shim on the Cricut</a>');
		expect(html).toContain('<a href="/list/plans/p1" class="md-link">');
		expect(html).not.toContain('](');
	});

	it('says so plainly when the week is empty', () => {
		const md = fallbackMarkdown(buildMaterial('2026-12-21', empty));
		expect(md).toContain('Nothing was recorded this week.');
		expect(md).toContain("No experiment was named in this week's notes.");
		expect(md).toContain('No meeting decisions were recorded this week.');
		expect(md).toContain('Nothing with a due date in the next two weeks.');
	});

	it('does not let a title break out of its line or its link', () => {
		const m = buildMaterial('2026-12-21', { ...empty, doneTasks: [task({ title: 'Fix [x](javascript:alert(1))\n## Decisions <b>' })] });
		const md = fallbackMarkdown(m);
		expect(md.split('\n').filter((l) => l.startsWith('## '))).toHaveLength(4);
		const html = renderDigestMarkdown(md);
		expect(html).not.toContain('javascript:alert(1)"');
		expect(html).not.toContain('<b>');
	});
});

describe('links and titles', () => {
	it('builds source links, skipping unknown and repeated references', () => {
		const sources = [{ ref: 'S1', kind: 'task' as const, id: 'a', label: 'One', href: '/list/item/a' }, { ref: 'S2', kind: 'plan' as const, id: 'b', label: 'Two', href: '/list/plans/b' }];
		expect(sourceLinks(['S2', 'S9', 'S1', 'S2'], sources)).toBe(' ([Two](/list/plans/b), [One](/list/item/a))');
		expect(sourceLinks(['S9'], sources)).toBe('');
	});
	it('names the issue by its Monday', () => {
		expect(issueTitle('2026-12-28')).toBe('Week of December 28, 2026');
	});
	it('points each kind of source at its page', () => {
		expect(hrefFor('task', 'a b')).toBe('/list/item/a%20b');
		expect(hrefFor('plan', 'p')).toBe('/list/plans/p');
		expect(hrefFor('eod', 'm', 'jacob')).toBe('/list/voice/journal?who=jacob');
		expect(hrefFor('meeting', 'm', 'jacob')).toBe('/list/voice');
	});
});

describe('daily summaries (hub PRD 18 R24)', () => {
	const raw = { memos: [], plans: [], doneTasks: [], openTasks: [] };
	it('adds the week’s nightly summaries, oldest first, and leaves the rest as it was', () => {
		const m = buildMaterial('2026-12-23', {
			...raw,
			dailySummaries: [
				{ day: '2026-12-23', summary: { headline: 'Rail quote arrived.', decisions: [{ text: 'Order two rails' }, { text: '' }] } },
				{ day: '2026-12-21', summary: { headline: 'The  shim is cut.', decisions: [] } },
				{ day: '2026-12-28', summary: { headline: 'Next week', decisions: [] } },
				{ day: '2026-12-22', summary: { headline: '', decisions: [] } }
			]
		});
		expect(m.dailySummaries).toEqual([
			{ day: '2026-12-21', headline: 'The shim is cut.', decisions: [] },
			{ day: '2026-12-23', headline: 'Rail quote arrived.', decisions: ['Order two rails'] }
		]);
		expect(m.sources).toEqual([]);
		expect(fallbackMarkdown(m)).toBe(fallbackMarkdown(buildMaterial('2026-12-23', raw)));
	});
	it('is empty when none are given', () => {
		expect(buildMaterial('2026-12-23', raw).dailySummaries).toEqual([]);
	});
	it('carries byGoal when the day has it (hub PRD 25 R13), and leaves the key out when it does not', () => {
		const m = buildMaterial('2026-12-23', {
			...raw,
			dailySummaries: [
				{
					day: '2026-12-23',
					summary: {
						headline: 'Heater is mounted.',
						decisions: [],
						byGoal: [
							{ goalId: 'g1', number: 'GOAL-001', title: 'Build wax filling system', moved: ['Heater  mounted'], next: ['Wire the pump'], blocked: [] },
							{ goalId: 'g2', number: 'GOAL-002', title: 'Ship validation lot', moved: [], next: [], blocked: [] }
						]
					}
				},
				{ day: '2026-12-22', summary: { headline: 'Quiet day.', decisions: [], byGoal: [] } }
			]
		});
		expect(m.dailySummaries).toEqual([
			{ day: '2026-12-22', headline: 'Quiet day.', decisions: [] },
			{ day: '2026-12-23', headline: 'Heater is mounted.', decisions: [], byGoal: [{ goal: 'GOAL-001 Build wax filling system', moved: ['Heater mounted'], next: ['Wire the pump'], blocked: [] }] }
		]);
	});
});

describe('team size accuracy this week (hub PRD 25 R23)', () => {
	it('is the median of actual over estimate for the week’s finished tasks that had both, and absent when none had', () => {
		const sized = (id: string, estimateDays: unknown, actualDays: unknown, day = '2026-12-23') => task({ _id: id, estimateDays, actualDays, completedDate: at(day) });
		const m = buildMaterial('2026-12-21', { ...empty, doneTasks: [sized('a', 1, 2), sized('b', 0.5, 2), sized('c', 2, 2), sized('d', 1, null), sized('e', 0, 3), sized('f', 1, 9, '2026-12-29')] });
		expect(m.sizeAccuracy).toEqual({ ratio: 2, count: 3 });
		expect(JSON.parse(materialForPrompt(m)).sizeAccuracy).toBe('Team size accuracy this week: tasks took 2x their estimate (median of 3).');
		const none = buildMaterial('2026-12-21', { ...empty, doneTasks: [task({})] });
		expect('sizeAccuracy' in none).toBe(false);
		expect('sizeAccuracy' in JSON.parse(materialForPrompt(none))).toBe(false);
	});
});

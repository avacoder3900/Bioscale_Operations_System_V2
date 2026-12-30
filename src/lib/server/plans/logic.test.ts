import { describe, expect, it } from 'vitest';
import { ageDays, cleanPlanFields, cleanSteps, finalizeProblems, pickReviewer, planGaps, renderPlanMarkdown, sameTitle, PLAN_MAX_STEPS } from './logic';

const step = (over: any = {}) => ({
	title: 'Cut aluminum shim on the Cricut',
	description: 'One layer, for three devices.',
	doneWhen: 'Three shims are cut and bagged.',
	ownerUsername: 'andres',
	...over
});

describe('cleanSteps', () => {
	it('trims text, drops empty rows, and keeps a taskId', () => {
		expect(
			cleanSteps([{ title: '  Cut   shim  ', description: ' a \n\n\n b ', doneWhen: ' done ', ownerUsername: 'andres', taskId: 't1' }, {}, null, 'x', { title: '' }])
		).toEqual([{ title: 'Cut shim', description: 'a\n\nb', doneWhen: 'done', ownerUsername: 'andres', taskId: 't1' }]);
	});

	it('an owner who is not on the team becomes Holding, never a guess; "holding" is Holding', () => {
		const out = cleanSteps(
			[step({ ownerUsername: 'ANDRES' }), step({ title: 'B step here', ownerUsername: 'mallory' }), step({ title: 'C step here', ownerUsername: 'holding' }), step({ title: 'D step here', ownerUsername: undefined, owner: 'jacob' })],
			['andres', 'jacob']
		);
		expect(out.map((s) => s.ownerUsername)).toEqual(['andres', null, null, 'jacob']);
	});

	it('caps the number of steps', () => {
		expect(cleanSteps(Array.from({ length: 60 }, (_, i) => ({ title: `Step ${i}` })))).toHaveLength(PLAN_MAX_STEPS);
	});
});

describe('cleanPlanFields', () => {
	it('missing parts come back empty, never invented', () => {
		expect(cleanPlanFields({ title: ' Shim trial ' })).toEqual({ title: 'Shim trial', context: '', goal: '', deliverable: '', steps: [] });
		expect(cleanPlanFields(null)).toEqual({ title: '', context: '', goal: '', deliverable: '', steps: [] });
	});
});

describe('renderPlanMarkdown', () => {
	it('renders the sections that have text, and the steps in order with owner and done-when', () => {
		const md = renderPlanMarkdown({
			title: 'Shim trial',
			context: '',
			goal: 'Know whether one layer fixes the seat',
			deliverable: 'A table of 3 devices',
			steps: [step(), step({ title: 'Fit one shim layer on three devices', description: '', doneWhen: '', ownerUsername: null })],
			meeting: 'Task system (2026-12-29)'
		});
		expect(md).toBe(
			'# Shim trial\n\nFrom the meeting: Task system (2026-12-29)\n\n## Goal\n\nKnow whether one layer fixes the seat\n\n## Deliverable\n\nA table of 3 devices\n\n## Steps\n\n' +
				'1. **Cut aluminum shim on the Cricut** (andres)\n   One layer, for three devices.\n   Done when: Three shims are cut and bagged.\n' +
				'2. **Fit one shim layer on three devices**\n'
		);
		expect(md).not.toContain('## Context');
	});

	it('an empty draft still renders a title', () => {
		expect(renderPlanMarkdown({})).toBe('# Untitled plan\n');
	});
});

describe("planGaps (Ask what's missing)", () => {
	it('a complete plan has no gaps', () => {
		expect(planGaps({ title: 'Shim trial', goal: 'g', deliverable: 'd', steps: [step()] })).toEqual([]);
	});

	it('names a missing goal, deliverable and steps as questions', () => {
		const gaps = planGaps({ title: 'Shim trial', goal: '', deliverable: '', steps: [] });
		expect(gaps.map((g) => [g.step, g.field])).toEqual([
			[null, 'goal'],
			[null, 'deliverable'],
			[null, 'steps']
		]);
		expect(gaps.every((g) => g.question.endsWith('?'))).toBe(true);
	});

	it('checks every step with the task standard: unclear short line, no description, no done-when, no owner', () => {
		const gaps = planGaps({
			title: 'Shim trial',
			goal: 'g',
			deliverable: 'd',
			steps: [step(), step({ title: 'Look into rail stuff', description: '', doneWhen: '', ownerUsername: null })]
		});
		expect(gaps.map((g) => [g.step, g.field])).toEqual([
			[1, 'step_title'],
			[1, 'description'],
			[1, 'done_when'],
			[1, 'owner']
		]);
		expect(gaps[0].question).toContain('says "look into"');
		expect(gaps[0].question).toContain('Step 2');
	});

	it('a step with no short line is asked for one', () => {
		const [g] = planGaps({ title: 't', goal: 'g', deliverable: 'd', steps: [step({ title: '' })] });
		expect(g).toMatchObject({ step: 0, field: 'step_title', question: 'Step 1 has no short line. What is the step, in 3 to 9 words?' });
	});
});

describe('finalizeProblems', () => {
	it('needs a title, a step, and a short line on every step; gaps do not block', () => {
		expect(finalizeProblems({ title: '', steps: [] })).toEqual(['Give the plan a title.', 'Add at least one step.']);
		expect(finalizeProblems({ title: 't', steps: [step({ title: '' })] })).toEqual(['Step 1 needs a short line.']);
		expect(finalizeProblems({ title: 't', goal: '', steps: [step({ doneWhen: '', ownerUsername: null })] })).toEqual([]);
	});
});

describe('pickReviewer (C4)', () => {
	const people = [
		{ _id: 'u1', username: 'jacob' },
		{ _id: 'u2', username: 'alejandro' },
		{ _id: 'u3', username: 'nick' }
	];
	it('the configured reviewer first, then the manager, then Jacob', () => {
		expect(pickReviewer(people, { configured: 'Alejandro', managerUsername: 'nick' })?._id).toBe('u2');
		expect(pickReviewer(people, { managerUsername: 'nick' })?._id).toBe('u3');
		expect(pickReviewer(people)?._id).toBe('u1');
	});
	it('a name that is not an active person is skipped; nobody at all is null', () => {
		expect(pickReviewer(people, { configured: 'gone', managerUsername: 'also-gone' })?._id).toBe('u1');
		expect(pickReviewer([{ _id: 'u3', username: 'nick' }])).toBeNull();
	});
});

describe('sameTitle and ageDays', () => {
	it('titles that differ only in case and punctuation are the same', () => {
		expect(sameTitle('Shim Trial.', 'shim  trial')).toBe(true);
		expect(sameTitle('Shim trial', 'Shim trial 2')).toBe(false);
	});
	it('counts whole days, never negative', () => {
		const now = new Date('2026-12-29T18:00:00Z');
		expect(ageDays('2026-12-26T17:00:00Z', now)).toBe(3);
		expect(ageDays('2026-12-29T17:00:00Z', now)).toBe(0);
		expect(ageDays('2027-01-01T00:00:00Z', now)).toBe(0);
		expect(ageDays(null, now)).toBe(0);
	});
});

import { beforeEach, describe, expect, it, vi } from 'vitest';

// The meeting effect with the LLM call and the plan service mocked.
const state = vi.hoisted(() => ({
	key: true,
	calls: [] as any[],
	llm: null as null | ((input: any) => Promise<any>),
	replaced: [] as any[],
	planIds: ['p1'] as string[]
}));
vi.mock('./llm', () => ({
	hasLlmKey: () => state.key,
	MAX_LLM_TRANSCRIPT_CHARS: 20000,
	MAX_PROCESSABLE_CHARS: 120000,
	splitTranscript: (t: string) => t.match(/[\s\S]{1,18000}/g) ?? []
}));
vi.mock('./meeting-llm', async (orig) => ({
	...(await orig<typeof import('./meeting-llm')>()),
	parseMeetingChunk: vi.fn(async (input: any) => {
		state.calls.push(input);
		return state.llm!(input);
	})
}));
vi.mock('$lib/server/plans/service', () => ({
	replaceMemoDrafts: vi.fn(async (memo: any, plans: any[], actor: any) => {
		state.replaced.push({ memoId: memo._id, plans, actor });
		return { planIds: [...state.planIds, ...plans.map((_, i) => `draft${i + 1}`)], drafts: plans.length };
	})
}));

import { meetingMessage, runMeetingParts, KEPT_MESSAGE, NOT_PARSED_MESSAGE, type LooseTaskDraft } from './meeting-parts';

const jacob = { _id: 'u1', username: 'jacob' };
const parts = (over: any = {}) => ({ plans: [], looseTasks: [], decisions: [], openQuestions: [], ...over });
const aPlan = (title: string, steps: string[] = ['Write the task standard document']) => ({
	title,
	context: '',
	goal: 'A goal',
	deliverable: '',
	steps: steps.map((t) => ({ title: t, description: '', doneWhen: '', ownerUsername: null }))
});
const loose = (title: string, over: any = {}) => ({ title, description: '', doneWhen: '', ownerUsername: null, ...over });

let proposed: LooseTaskDraft[][];
const deps = () => ({
	actor: jacob,
	team: async () => [
		{ _id: 'u1', username: 'jacob', name: 'Jacob Quick' },
		{ _id: 'u2', username: 'alejandro' }
	],
	createItems: async (drafts: LooseTaskDraft[]) => {
		proposed.push(drafts);
		return proposed.flat().map((_, i) => `t${i + 1}`);
	},
	footer: 'Voice note m1, recorded Dec 29, 2026',
	cutTitle: (s: string, max = 200) => s.slice(0, max)
});
const memo = (over: any = {}) => ({
	_id: 'm1',
	kind: 'meeting',
	title: 'Task system and onboarding',
	restTitle: 'Task system and onboarding',
	transcript: 'We agreed the task standard.',
	recordedAt: new Date('2026-12-29T18:00:00Z'),
	speaker: jacob,
	needsPerson: false,
	...over
});

beforeEach(() => {
	Object.assign(state, { key: true, calls: [], llm: async () => parts(), replaced: [], planIds: [] });
	proposed = [];
});

describe('no LLM key', () => {
	it('the meeting is stored with empty parts and says it is not parsed yet', async () => {
		state.key = false;
		const out = await runMeetingParts(memo(), deps());
		expect(out).toEqual({
			status: 'skipped',
			message: NOT_PARSED_MESSAGE,
			extra: { parts: { decisions: [], openQuestions: [], looseTasks: [], planIds: [], parsedAt: null } }
		});
		expect(state.calls).toHaveLength(0);
		expect(state.replaced).toHaveLength(0);
		expect(proposed).toHaveLength(0);
	});

	it('a re-run with no key keeps what an earlier run found', async () => {
		state.key = false;
		const out = await runMeetingParts(memo({ parts: { decisions: ['D'], planIds: ['p1'], parsedAt: new Date() } }), deps());
		expect(out).toEqual({ status: 'ok', message: KEPT_MESSAGE });
	});
});

describe('with a key', () => {
	it('plans become drafts, loose tasks go to holding with the suggested owner on the first line, the rest is stored on the memo', async () => {
		state.llm = async () =>
			parts({
				plans: [aPlan('Task standard')],
				looseTasks: [loose('Label finished-goods area for boxed SPUs', { description: 'Boxed SPUs have no marked place.', doneWhen: 'The area has a label.', ownerUsername: 'alejandro' }), loose('Order 200 uL tips')],
				decisions: ['A task is a short line plus a description.'],
				openQuestions: ['Is email an input?']
			});
		const out = await runMeetingParts(memo(), deps());
		expect(out.status).toBe('ok');
		expect(out.llmUsed).toBe(true);
		expect(out.message).toBe('1 draft plan, 2 loose tasks in holding, 1 decision, 1 open question');
		expect(state.replaced).toEqual([{ memoId: 'm1', plans: [aPlan('Task standard')], actor: jacob }]);
		expect(proposed[0]).toEqual([
			{
				title: 'Label finished-goods area for boxed SPUs',
				description: 'Suggested owner: alejandro\n\nBoxed SPUs have no marked place.\n\nVoice note m1, recorded Dec 29, 2026',
				doneWhen: 'The area has a label.',
				assigneeId: null,
				project: 'Task system and onboarding'
			},
			{ title: 'Order 200 uL tips', description: 'Voice note m1, recorded Dec 29, 2026', doneWhen: null, assigneeId: null, project: 'Task system and onboarding' }
		]);
		expect(out.extra).toMatchObject({
			'parts.decisions': ['A task is a short line plus a description.'],
			'parts.openQuestions': ['Is email an input?'],
			'parts.planIds': ['draft1'],
			'effects.chunksTotal': 1
		});
		expect((out.extra!['parts.looseTasks'] as any[]).map((t) => [t.title, t.ownerUsername])).toEqual([
			['Label finished-goods area for boxed SPUs', 'alejandro'],
			['Order 200 uL tips', null]
		]);
		expect(out.extra!['parts.parsedAt']).toBeInstanceOf(Date);
		expect(state.calls[0]).toMatchObject({ title: 'Task system and onboarding', speaker: 'jacob', transcript: 'We agreed the task standard.' });
		expect(state.calls[0].part).toBeUndefined();
	});

	it('a meeting with nothing in it parses to empty parts and says so', async () => {
		const out = await runMeetingParts(memo(), deps());
		expect(out).toMatchObject({ status: 'ok', message: 'Parsed. Nothing to propose.' });
		expect(state.replaced[0].plans).toEqual([]);
		expect(out.extra).toMatchObject({ 'parts.decisions': [], 'parts.planIds': [] });
	});

	it('a re-run keeps the finalized plans the plan service reports', async () => {
		state.planIds = ['final1'];
		state.llm = async () => parts({ plans: [aPlan('Onboarding goals')] });
		const out = await runMeetingParts(memo({ parts: { planIds: ['final1', 'oldDraft'], parsedAt: new Date() } }), deps());
		expect(out.extra!['parts.planIds']).toEqual(['final1', 'draft1']);
		expect(out.message).toBe('1 draft plan, 0 loose tasks in holding, 0 decisions, 0 open questions');
	});

	it('a long transcript is read in chunks, one call each, each told the plans so far; the results are merged', async () => {
		state.llm = async (input) =>
			parts({
				plans: [aPlan('Task standard', [`Step from part ${input.part.index}`])],
				looseTasks: [loose('Order 200 uL tips'), loose(`Task from part ${input.part.index}`)],
				decisions: [`Decision ${input.part.index}`, 'Said every time.'],
				openQuestions: []
			});
		const out = await runMeetingParts(memo({ transcript: 'x'.repeat(40000) }), deps());
		expect(state.calls.map((c) => [c.part, c.transcript.length, c.earlierPlans])).toEqual([
			[{ index: 1, of: 3 }, 18000, []],
			[{ index: 2, of: 3 }, 18000, ['Task standard']],
			[{ index: 3, of: 3 }, 4000, ['Task standard']]
		]);
		expect(state.replaced[0].plans).toHaveLength(1);
		expect(state.replaced[0].plans[0].steps.map((s: any) => s.title)).toEqual(['Step from part 1', 'Step from part 2', 'Step from part 3']);
		expect(proposed[0].map((d) => d.title)).toEqual(['Order 200 uL tips', 'Task from part 1', 'Task from part 2', 'Task from part 3']);
		expect(out.extra).toMatchObject({ 'parts.decisions': ['Decision 1', 'Said every time.', 'Decision 2', 'Decision 3'], 'effects.chunksTotal': 3, 'effects.chunksDone': 3 });
	});

	it('a chunk that fails fails the whole run before anything is written, so a retry starts clean', async () => {
		state.llm = async (input) => {
			if (input.part.index === 2) throw new Error('overloaded');
			return parts({ plans: [aPlan('Task standard')] });
		};
		await expect(runMeetingParts(memo({ transcript: 'y'.repeat(30000) }), deps())).rejects.toThrow('overloaded');
		expect(state.replaced).toHaveLength(0);
		expect(proposed).toHaveLength(0);
	});

	it('past 120 000 characters it is stored and not processed, key or no key', async () => {
		const message = 'Transcript too long to process (120001 characters). Split the recording.';
		await expect(runMeetingParts(memo({ transcript: 'x'.repeat(120001) }), deps())).rejects.toThrow(message);
		state.key = false;
		await expect(runMeetingParts(memo({ transcript: 'x'.repeat(120001) }), deps())).rejects.toThrow(message);
		expect(state.calls).toHaveLength(0);
	});

	it('an empty transcript is only stored; a note nobody is named on has no speaker', async () => {
		expect(await runMeetingParts(memo({ transcript: '  ' }), deps())).toMatchObject({ status: 'skipped', message: 'Stored' });
		await runMeetingParts(memo({ needsPerson: true }), deps());
		expect(state.calls[0].speaker).toBeNull();
	});
});

describe('meetingMessage', () => {
	it('counts each part in plain words', () => {
		expect(meetingMessage({ drafts: 2, looseTasks: 1, decisions: 0, openQuestions: 3 })).toBe('2 draft plans, 1 loose task in holding, 0 decisions, 3 open questions');
		expect(meetingMessage({ drafts: 0, looseTasks: 0, decisions: 0, openQuestions: 0 })).toBe('Parsed. Nothing to propose.');
	});
});

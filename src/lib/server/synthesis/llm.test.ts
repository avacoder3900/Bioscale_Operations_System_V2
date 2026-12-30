/** The nightly call (hub PRD 18 R11) with the model replaced: one retry on a malformed answer, tokens counted, cost only when priced. */
import { describe, it, expect, vi } from 'vitest';
import { costUsd, writeSynthesis, type ModelCall } from './llm';
import { buildInput } from './gather';
import { NIGHTLY_PROMPT_V1, NIGHTLY_PROMPT_V2 } from './prompt';

const { input, known } = buildInput({
	day: '2026-12-29',
	people: [{ _id: 'u1', username: 'jacob' }],
	memos: [{ _id: 'e1', kind: 'eod', speaker: { username: 'jacob' }, transcript: 'Shim is cut.', recordedAt: new Date('2026-12-29T23:00:00Z') }],
	plans: [],
	sessions: [],
	sessionNotes: [],
	audits: [],
	lists: [{ username: 'jacob', items: [{ id: 't1', trackingNumber: 'TASK-1', title: 'Cut aluminum shim on the Cricut', listStatus: 'doing' }] }],
	holding: []
});
const good = JSON.stringify({
	headline: 'The shim is cut.',
	byPerson: [{ username: 'jacob', did: ['Cut the shim'], doing: [], blocked: [], reported: true }],
	decisions: [],
	risks: [],
	proposals: [{ type: 'mark_done', taskId: 't1', username: '', title: '', description: '', doneWhen: '', waitingOn: '', order: [], missing: '', reason: 'He said it is cut.', sources: ['n1'] }]
});
const reply = (text: string) => ({ text, model: 'test-model', tokens: { input: 100, output: 10 } });

describe('writeSynthesis', () => {
	it('sends the versioned prompt and the labelled blocks, and checks the answer', async () => {
		const call = vi.fn<ModelCall>(async () => reply(good));
		const w = await writeSynthesis(input, known, call);
		expect(call).toHaveBeenCalledTimes(1);
		const [system, user] = call.mock.calls[0];
		expect(system.startsWith(NIGHTLY_PROMPT_V2.split('{{')[0])).toBe(true); // nightly-v2 is the one sent (hub PRD 25)
		expect(system).not.toBe(NIGHTLY_PROMPT_V1);
		expect(user).toContain('<now_plan>');
		expect(user).toContain('<eod_notes>');
		expect(user).toContain('Shim is cut.');
		expect(w.proposals.map((p) => [p.type, p.taskId, p.sources])).toEqual([['mark_done', 't1', ['n1']]]);
		expect(w.model).toBe('test-model');
		expect(w.tokens).toEqual({ input: 100, output: 10 });
	});

	it('asks once more after a malformed answer', async () => {
		const call = vi.fn<ModelCall>().mockResolvedValueOnce(reply('not json')).mockResolvedValueOnce(reply(good));
		const w = await writeSynthesis(input, known, call);
		expect(call).toHaveBeenCalledTimes(2);
		expect(w.proposals).toHaveLength(1);
		expect(w.tokens).toEqual({ input: 200, output: 20 });
	});

	it('gives up after the second malformed answer', async () => {
		const call = vi.fn<ModelCall>().mockResolvedValueOnce(reply('{"headline":1}')).mockResolvedValueOnce(reply('[]'));
		await expect(writeSynthesis(input, known, call)).rejects.toThrow('could not be read');
		expect(call).toHaveBeenCalledTimes(2);
	});

	it('does not retry a failed call', async () => {
		const call = vi.fn<ModelCall>(async () => {
			throw new Error('overloaded');
		});
		await expect(writeSynthesis(input, known, call)).rejects.toThrow('overloaded');
		expect(call).toHaveBeenCalledTimes(1);
	});
});

describe('costUsd', () => {
	it('is null until prices are configured', () => {
		expect(costUsd({ input: 1000, output: 1000 }, {})).toBeNull();
		expect(costUsd({ input: 1_000_000, output: 100_000 }, { SYNTHESIS_USD_PER_MTOK_IN: '2', SYNTHESIS_USD_PER_MTOK_OUT: '10' })).toBe(3);
	});
});

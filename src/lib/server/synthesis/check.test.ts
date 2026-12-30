/** checkSynthesis (hub PRD 18 R10): nothing the model names is trusted. */
import { describe, it, expect } from 'vitest';
import { CHECK_LIMITS, checkEdit, checkSynthesis, MalformedSynthesis } from './check';
import type { Known } from './gather';

const known: Known = {
	usernames: ['jacob', 'alejandro'],
	taskIds: ['t1', 't2', 't3'],
	byNumber: { 'TASK-1': 't1', 'TASK-2': 't2', 'TASK-3': 't3' },
	ownerOf: { t1: 'jacob', t2: 'alejandro', t3: null },
	sourceIds: ['n1', 'n2', 'l1']
};
const blank = { taskId: '', username: '', title: '', description: '', doneWhen: '', waitingOn: '', order: [], missing: '', reason: 'Because the note says so.', sources: ['n1'] };
const answer = (proposals: any[], more: Record<string, unknown> = {}) => ({ headline: 'The shim is cut.', byPerson: [], decisions: [], risks: [], proposals, ...more });

describe('checkSynthesis', () => {
	it('throws on an answer that is not the object asked for', () => {
		for (const bad of [null, 'text', [], {}, { headline: 'x' }, { headline: 'x', byPerson: [], proposals: 'none' }]) expect(() => checkSynthesis(bad, known)).toThrow(MalformedSynthesis);
	});

	it('keeps each well-formed type with only the fields it uses', () => {
		const r = checkSynthesis(
			answer([
				{ ...blank, type: 'mark_done', taskId: 't1', title: 'ignored' },
				{ ...blank, type: 'follow_up', taskId: 'TASK-1', title: 'Fit shim with brackets on', description: 'Second pass.' },
				{ ...blank, type: 'add_task', username: 'Alejandro', title: 'Find second medical waste supplier', doneWhen: 'Quote in hand' },
				{ ...blank, type: 'add_task', title: 'Label finished-goods area for boxed SPUs' },
				{ ...blank, type: 'assign', taskId: 't3', username: 'jacob' },
				{ ...blank, type: 'move_to_holding', taskId: 't2' },
				{ ...blank, type: 'set_waiting', taskId: 't2', waitingOn: 'rail supplier' },
				{ ...blank, type: 'reorder', username: 'jacob', order: ['t1', 't2', 'nope', 't1'] },
				{ ...blank, type: 'needs_detail', taskId: 't3', missing: 'Which scanner model.' }
			]),
			known
		);
		expect(r.dropped).toBe(0);
		expect(r.proposals.map((p) => [p.id, p.type, p.taskId, p.username, p.payload])).toEqual([
			['p1', 'mark_done', 't1', null, {}],
			['p2', 'follow_up', 't1', null, { title: 'Fit shim with brackets on', description: 'Second pass.' }],
			['p3', 'add_task', null, 'alejandro', { title: 'Find second medical waste supplier', doneWhen: 'Quote in hand' }],
			['p4', 'add_task', null, null, { title: 'Label finished-goods area for boxed SPUs' }],
			['p5', 'assign', 't3', 'jacob', {}],
			['p6', 'move_to_holding', 't2', null, {}],
			['p7', 'set_waiting', 't2', null, { waitingOn: 'rail supplier' }],
			['p8', 'reorder', null, 'jacob', { order: ['t1'] }], // only that person's own items
			['p9', 'needs_detail', 't3', null, { missing: 'Which scanner model.' }]
		]);
		expect(r.proposals.every((p) => p.decision === 'pending' && p.reason === 'Because the note says so.')).toBe(true);
	});

	it('drops and counts proposals about unknown usernames or task ids, and ones missing what their type needs', () => {
		const r = checkSynthesis(
			answer([
				{ ...blank, type: 'mark_done', taskId: 'made-up' },
				{ ...blank, type: 'mark_done', taskId: 'TASK-999' },
				{ ...blank, type: 'assign', taskId: 't3', username: 'nicholas' },
				{ ...blank, type: 'add_task', title: 'Order new tips', username: 'someone-else' },
				{ ...blank, type: 'mark_done', taskId: 't1', username: 'stranger' },
				{ ...blank, type: 'invent', taskId: 't1' },
				{ ...blank, type: 'follow_up', taskId: 't1' }, // no short line
				{ ...blank, type: 'add_task' },
				{ ...blank, type: 'set_waiting', taskId: 't1' }, // waiting on nothing
				{ ...blank, type: 'reorder', username: 'jacob', order: ['t2'] }, // not jacob's item
				{ ...blank, type: 'assign', taskId: 't1', username: 'jacob' }, // already jacob's
				{ ...blank, type: 'move_to_holding', taskId: 't3' }, // already in holding
				{ ...blank, type: 'needs_detail', taskId: 't3' },
				{ ...blank, type: 'mark_done', taskId: 't2' }
			]),
			known
		);
		expect(r.dropped).toBe(13);
		expect(r.proposals.map((p) => [p.id, p.type, p.taskId])).toEqual([['p1', 'mark_done', 't2']]);
	});

	it('keeps only source ids that were sent', () => {
		const r = checkSynthesis(answer([{ ...blank, type: 'mark_done', taskId: 't1', sources: ['n1', 'zz9', 'n1', 'l1', 42] }]), known);
		expect(r.proposals[0].sources).toEqual(['n1', 'l1']);
	});

	it('cuts text to its limits and caps proposals at 60', () => {
		const long = 'x'.repeat(5000);
		const r = checkSynthesis(
			answer(
				Array.from({ length: 75 }, () => ({ ...blank, type: 'add_task', title: long, description: long, doneWhen: long, reason: long })),
				{ headline: long, risks: Array.from({ length: 50 }, () => long) }
			),
			known
		);
		expect(r.proposals).toHaveLength(CHECK_LIMITS.proposals);
		expect(r.dropped).toBe(15);
		const p = r.proposals[0];
		expect(p.payload.title).toHaveLength(CHECK_LIMITS.title);
		expect(p.payload.description).toHaveLength(CHECK_LIMITS.description);
		expect(p.payload.doneWhen).toHaveLength(CHECK_LIMITS.doneWhen);
		expect(p.reason).toHaveLength(CHECK_LIMITS.reason);
		expect(r.summary.headline).toHaveLength(CHECK_LIMITS.headline);
		expect(r.summary.risks).toHaveLength(CHECK_LIMITS.risks);
	});

	it('summary: unknown people are left out, an unknown decision maker is blanked', () => {
		const r = checkSynthesis(
			answer([], {
				byPerson: [
					{ username: 'JACOB', did: ['Cut the shim'], doing: [], blocked: [], reported: true },
					{ username: 'nicholas', did: ['x'], doing: [], blocked: [], reported: true },
					{ username: 'alejandro', did: [], doing: [], blocked: ['Rail quote'], reported: false },
					{ username: 'jacob', did: ['again'], doing: [], blocked: [], reported: true }
				],
				decisions: [
					{ text: 'Jacob reviews the draft', by: 'jacob', source: 'n2' },
					{ text: 'Ship Friday', by: 'the board', source: 'x1' },
					{ text: '', by: 'jacob', source: 'n1' }
				]
			}),
			known
		);
		expect(r.summary.byPerson).toEqual([
			{ username: 'jacob', did: ['Cut the shim'], doing: [], blocked: [], reported: true },
			{ username: 'alejandro', did: [], doing: [], blocked: ['Rail quote'], reported: false }
		]);
		expect(r.summary.decisions).toEqual([
			{ text: 'Jacob reviews the draft', by: 'jacob', source: 'n2' },
			{ text: 'Ship Friday', by: null, source: null }
		]);
	});
});

describe('checkEdit', () => {
	const k = { usernames: ['jacob', 'alejandro'], taskIds: ['t1', 't2'] };
	it('keeps only the fields the type allows, cut to their limits', () => {
		expect(checkEdit('add_task', { title: '  Cut   shim ', description: 'Why', doneWhen: 'Fits', username: 'JACOB', order: ['t1'], waitingOn: 'x' }, k)).toEqual({
			payload: { title: 'Cut shim', description: 'Why', doneWhen: 'Fits', username: 'jacob' }
		});
		expect(checkEdit('mark_done', { title: 'x' }, k)).toEqual({ payload: null });
		expect(checkEdit('reorder', { order: ['t2', 'zz', 't1', 't2'] }, k)).toEqual({ payload: { order: ['t2', 't1'] } });
		expect(checkEdit('add_task', { username: '' }, k)).toEqual({ payload: { username: null } });
		expect(checkEdit('follow_up', null, k)).toEqual({ payload: null });
	});
	it('refuses an unknown owner, an empty short line and an empty order', () => {
		expect(checkEdit('assign', { username: 'nicholas' }, k)).toEqual({ error: '"nicholas" is not an active person.' });
		expect(checkEdit('assign', { username: '' }, k)).toHaveProperty('error');
		expect(checkEdit('add_task', { title: ' ' }, k)).toHaveProperty('error');
		expect(checkEdit('reorder', { order: ['zz'] }, k)).toHaveProperty('error');
		expect(checkEdit('add_task', 'text', k)).toHaveProperty('error');
	});
});

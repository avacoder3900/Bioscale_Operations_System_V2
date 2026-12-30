/** What accepting each proposal type does (hub PRD 18 R20): one list service call each. */
import { describe, it, expect } from 'vitest';
import { ApplyError, effectivePayload, planApply } from './apply';
import type { Proposal } from './check';

const ids: Record<string, string> = { jacob: 'u1', alejandro: 'u2' };
const ctx = { synthesisId: 'syn1', day: '2026-12-29', userIdOf: (u: string) => ids[u] ?? null };
const p = (over: Partial<Proposal>): Proposal => ({ id: 'p1', type: 'mark_done', taskId: null, username: null, payload: {}, reason: 'The note says it is finished.', sources: [], decision: 'accepted', ...over });

describe('planApply', () => {
	it('mark_done → setItemStatus done', () => {
		expect(planApply(p({ type: 'mark_done', taskId: 't1' }), ctx)).toEqual({ fn: 'setItemStatus', taskId: 't1', to: 'done', opts: { reason: 'Morning review 2026-12-29: The note says it is finished.' } });
	});
	it('follow_up → finishWithFollowUp', () => {
		expect(planApply(p({ type: 'follow_up', taskId: 't1', payload: { title: 'Fit shim with brackets on', description: 'Second pass.' } }), ctx)).toEqual({
			fn: 'finishWithFollowUp',
			taskId: 't1',
			next: { title: 'Fit shim with brackets on', description: 'Second pass.' }
		});
	});
	it('add_task → createListItem, on the owner’s list or in holding', () => {
		expect(planApply(p({ id: 'p4', type: 'add_task', username: 'alejandro', payload: { title: 'Find second waste supplier', doneWhen: 'Quote in hand' } }), ctx)).toEqual({
			fn: 'createListItem',
			input: { title: 'Find second waste supplier', doneWhen: 'Quote in hand', assigneeId: 'u2', source: 'synthesis', sourceRef: 'synthesis:syn1:p4' }
		});
		expect((planApply(p({ type: 'add_task', payload: { title: 'Label finished-goods area' } }), ctx) as any).input.assigneeId).toBeNull();
	});
	it('assign → assignItem to the person; move_to_holding → assignItem to nobody', () => {
		expect(planApply(p({ type: 'assign', taskId: 't3', username: 'jacob' }), ctx)).toEqual({ fn: 'assignItem', taskId: 't3', userId: 'u1' });
		expect(planApply(p({ type: 'move_to_holding', taskId: 't2' }), ctx)).toEqual({ fn: 'assignItem', taskId: 't2', userId: null });
	});
	it('set_waiting → setItemStatus waiting with what it waits on', () => {
		expect(planApply(p({ type: 'set_waiting', taskId: 't2', payload: { waitingOn: 'rail supplier' }, reason: '' }), ctx)).toEqual({
			fn: 'setItemStatus',
			taskId: 't2',
			to: 'waiting',
			opts: { waitingOn: 'rail supplier', reason: 'Morning review 2026-12-29' }
		});
	});
	it('reorder → reorderList for that person', () => {
		expect(planApply(p({ type: 'reorder', username: 'jacob', payload: { order: ['t1', 't4'] } }), ctx)).toEqual({ fn: 'reorderList', userId: 'u1', order: ['t1', 't4'] });
	});
	it('needs_detail → a note on the item, or updateItem when the reviewer wrote the detail in', () => {
		const base = p({ type: 'needs_detail', taskId: 't3', payload: { missing: 'Which scanner model.' } });
		expect(planApply(base, ctx)).toEqual({ fn: 'addManagerNote', taskId: 't3', note: 'Needs detail: Which scanner model.' });
		expect(planApply({ ...base, editedPayload: { title: 'Buy Epson ES-50 scanner for receiving', description: 'For paper POs.' } }, ctx)).toEqual({
			fn: 'updateItem',
			taskId: 't3',
			patch: { title: 'Buy Epson ES-50 scanner for receiving', description: 'For paper POs.' }
		});
	});

	it("the reviewer's edit replaces the model's field", () => {
		const edited = p({ type: 'add_task', username: 'alejandro', payload: { title: 'Old line', description: 'Old' }, editedPayload: { title: 'New line', username: 'jacob' } });
		expect(effectivePayload(edited)).toEqual({ title: 'New line', description: 'Old', username: 'jacob' });
		expect((planApply(edited, ctx) as any).input).toMatchObject({ title: 'New line', description: 'Old', assigneeId: 'u1' });
		const toHolding = p({ type: 'add_task', username: 'alejandro', payload: { title: 'Line' }, editedPayload: { username: null } });
		expect((planApply(toHolding, ctx) as any).input.assigneeId).toBeNull();
		expect(planApply(p({ type: 'assign', taskId: 't3', username: 'jacob', editedPayload: { username: 'alejandro' } }), ctx)).toEqual({ fn: 'assignItem', taskId: 't3', userId: 'u2' });
	});

	it('refuses what cannot be applied as it stands', () => {
		expect(() => planApply(p({ type: 'mark_done' }), ctx)).toThrow(ApplyError);
		expect(() => planApply(p({ type: 'assign', taskId: 't1', username: 'gone' }), ctx)).toThrow('gone is not an active person.');
		expect(() => planApply(p({ type: 'add_task', username: 'gone', payload: { title: 'x y z' } }), ctx)).toThrow(ApplyError);
		expect(() => planApply(p({ type: 'follow_up', taskId: 't1' }), ctx)).toThrow(ApplyError);
		expect(() => planApply(p({ type: 'reorder', username: 'jacob', payload: { order: [] } }), ctx)).toThrow(ApplyError);
		expect(() => planApply(p({ type: 'set_waiting', taskId: 't1' }), ctx)).toThrow(ApplyError);
	});
});

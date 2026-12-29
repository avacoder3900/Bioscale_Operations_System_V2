import { describe, expect, it } from 'vitest';
import { FOLLOW_UP_RULE, refResolver, sanitizeFollowUps } from './follow-up';

const tasks = [
	{ _id: 'a1', trackingNumber: 'TASK-301' },
	{ _id: 'b2', trackingNumber: 'TASK-288' },
	{ _id: 'c3' }
];
const resolve = refResolver(tasks);

describe('follow-up references', () => {
	it('finds a task by id, by number in any case, and by bare number', () => {
		expect(resolve('a1')).toBe('a1');
		expect(resolve(' task-301 ')).toBe('a1');
		expect(resolve('288')).toBe('b2');
		expect(resolve('c3')).toBe('c3');
	});
	it('knows nothing it was not given', () => {
		expect(resolve('TASK-999')).toBeNull();
		expect(resolve('')).toBeNull();
	});
});

describe('sanitizeFollowUps', () => {
	it('keeps a follow-up on a listed task and trims it', () => {
		const out = sanitizeFollowUps([{ taskRef: 'TASK-301', title: '  Try one shim layer   on three devices ', description: ' One layer first. ' }], resolve);
		expect(out).toEqual({ followUps: [{ taskId: 'a1', title: 'Try one shim layer on three devices', description: 'One layer first.' }], unresolved: [] });
	});
	it('drops a reference the model made up and says so', () => {
		const out = sanitizeFollowUps([{ taskRef: 'TASK-999', title: 'Order more shim stock', description: null }], resolve);
		expect(out.followUps).toEqual([]);
		expect(out.unresolved).toHaveLength(1);
		expect(out.unresolved[0]).toContain('Order more shim stock');
		expect(out.unresolved[0]).toContain('TASK-999');
	});
	it('accepts taskId as the reference, skips blank titles, and keeps the same next step once', () => {
		const out = sanitizeFollowUps(
			[
				{ taskId: 'b2', title: 'Measure the rail seat', description: null },
				{ taskRef: 'b2', title: 'measure the rail seat', description: 'again' },
				{ taskRef: 'b2', title: '   ', description: null },
				{ taskRef: 'b2', title: 'Write up the rail seat numbers', description: '' }
			],
			resolve
		);
		expect(out.followUps).toEqual([
			{ taskId: 'b2', title: 'Measure the rail seat', description: null },
			{ taskId: 'b2', title: 'Write up the rail seat numbers', description: null }
		]);
	});
	it('takes anything that is not a list as nothing, and stops at the cap', () => {
		expect(sanitizeFollowUps(undefined, resolve).followUps).toEqual([]);
		expect(sanitizeFollowUps({ taskRef: 'a1', title: 'x' }, resolve).followUps).toEqual([]);
		const many = Array.from({ length: 5 }, (_, i) => ({ taskRef: 'a1', title: `Step number ${i}`, description: null }));
		expect(sanitizeFollowUps(many, resolve, 2).followUps).toHaveLength(2);
	});
});

describe('the rule prompts are given', () => {
	it('names the phrases, the three fields and the no-double rule', () => {
		expect(FOLLOW_UP_RULE).toContain('finished X, next is Y');
		expect(FOLLOW_UP_RULE).toContain('X is done, now we need Y');
		for (const k of ['taskRef', 'title', 'description', 'followUps']) expect(FOLLOW_UP_RULE).toContain(k);
		expect(FOLLOW_UP_RULE).toContain('Do not also return the same next work as a new task');
	});
});

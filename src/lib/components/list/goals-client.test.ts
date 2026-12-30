import { describe, expect, it } from 'vitest';
import { goalLabel, goalsOf, groupByGoal, groupKeyOf, movedIds, nameOf, overCap, wordCount, wordsAdvised } from './goals-client';
import type { GoalRef } from '$lib/shared/goals';

const goal = (id: string, n: number): GoalRef => ({ id, number: `GOAL-00${n}`, title: `Goal ${n}`, horizon: 'now' });
const row = (id: string, g: GoalRef | null = null, routine = false) => ({ id, goal: g, routine: routine ? { kind: 'pm' } : null });

describe('goal title words', () => {
	it('counts words and says when the count is in the advised range', () => {
		expect(wordCount('')).toBe(0);
		expect(wordCount('  Build   wax filling system ')).toBe(4);
		expect(wordsAdvised(2)).toBe(false);
		expect(wordsAdvised(3)).toBe(true);
		expect(wordsAdvised(9)).toBe(true);
		expect(wordsAdvised(10)).toBe(false);
	});
});

describe('movedIds', () => {
	it('swaps with the neighbour and refuses to leave the list', () => {
		expect(movedIds(['a', 'b', 'c'], 'b', -1)).toEqual(['b', 'a', 'c']);
		expect(movedIds(['a', 'b', 'c'], 'b', 1)).toEqual(['a', 'c', 'b']);
		expect(movedIds(['a', 'b', 'c'], 'a', -1)).toBeNull();
		expect(movedIds(['a', 'b', 'c'], 'c', 1)).toBeNull();
		expect(movedIds(['a'], 'x', 1)).toBeNull();
	});
});

describe('groupByGoal', () => {
	const g1 = goal('g1', 1);
	const g2 = goal('g2', 2);

	it('orders groups by goal rank, then Routine, then No Goal, keeping row order inside', () => {
		const rows = [row('a'), row('b', g2), row('c', null, true), row('d', g1), row('e', g2)];
		const groups = groupByGoal(rows, ['g1', 'g2']);
		expect(groups.map((g) => g.label)).toEqual(['GOAL-001 Goal 1', 'GOAL-002 Goal 2', 'Routine', 'No Goal']);
		expect(groups.map((g) => g.items.map((i) => i.id))).toEqual([['d'], ['b', 'e'], ['c'], ['a']]);
	});

	it('puts a goal that is not in the rank list after the ranked ones and before Routine', () => {
		const groups = groupByGoal([row('a', null, true), row('b', goal('gx', 9)), row('c', g1)], ['g1']);
		expect(groups.map((g) => g.key)).toEqual(['goal:g1', 'goal:gx', 'routine']);
	});

	it('treats rows with no goal field as No Goal, and a routine row under a goal as the goal', () => {
		expect(groupByGoal([{}]).map((g) => g.key)).toEqual(['none']);
		expect(groupKeyOf(row('a', g1, true))).toBe('goal:g1');
		expect(groupByGoal([])).toEqual([]);
	});
});

describe('labels', () => {
	it('names goals, people and caps', () => {
		expect(goalLabel({ number: null, title: 'Ship It' })).toBe('Ship It');
		expect(goalsOf([row('a', goal('g1', 1)), row('b'), row('c', goal('g1', 1))]).map((g) => g.id)).toEqual(['g1']);
		expect(nameOf({ _id: 'u1', username: 'sam' }, [{ _id: 'u1', username: 'sam', displayName: 'Sam T' }])).toBe('Sam T');
		expect(nameOf({ _id: 'u2', username: 'lee' }, [])).toBe('lee');
		expect(nameOf(null)).toBe('');
		expect(overCap(7, 6)).toBe(true);
		expect(overCap(6, 6)).toBe(false);
	});
});

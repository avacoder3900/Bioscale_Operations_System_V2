/** nightly-v2 (hub PRD 25 §3) is pinned like v1: a changed word must come with a new version. */
import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { TASK_STANDARD_TEXT } from '../list/task-standard';
import {
	CURRENT_PROMPT_VERSION,
	NIGHTLY_PROMPT_V1,
	NIGHTLY_PROMPT_V2,
	NIGHTLY_PROMPT_VERSION_V2,
	nightlySystemPrompt,
	nightlySystemPromptV1,
	PROPOSAL_TYPES,
	PROPOSAL_TYPES_V2,
	SYNTHESIS_SCHEMA_V2
} from './prompt';

describe('nightly prompt v2', () => {
	it('is version nightly-v2, and it is the one the job uses', () => {
		expect(NIGHTLY_PROMPT_VERSION_V2).toBe('nightly-v2');
		expect(CURRENT_PROMPT_VERSION).toBe('nightly-v2');
		expect(nightlySystemPrompt()).toBe(NIGHTLY_PROMPT_V2.replace('{{TASK_STANDARD_TEXT}}', TASK_STANDARD_TEXT));
		expect(nightlySystemPromptV1()).toBe(NIGHTLY_PROMPT_V1.replace('{{TASK_STANDARD_TEXT}}', TASK_STANDARD_TEXT));
	});

	it('is the PRD text, word for word (change the text → new version, new constant, new hash)', () => {
		expect(createHash('sha256').update(NIGHTLY_PROMPT_V2).digest('hex')).toBe('a22d32973e57174a425599af1b425c3bfdfa199f92fc73a9993e90409b836a00');
	});

	it('is v1 with the new type list, rules 10 to 19 and byGoal, and nothing else changed', () => {
		const lines1 = NIGHTLY_PROMPT_V1.split('\n');
		const lines2 = NIGHTLY_PROMPT_V2.split('\n');
		const isType = (l: string) => /^- [a-z_]+: /.test(l) && [...PROPOSAL_TYPES_V2].some((t) => l.startsWith(`- ${t}:`));
		const added = lines2.filter((l) => !lines1.includes(l) && !isType(l));
		expect(added.map((l) => l.slice(0, 12))).toEqual(['- byGoal: fo', '10. Goals ar', '11. Work a p', '12. Respect ', '13. Balance ', '14. Size is ', '15. People h', '16. Prefer s', '17. When a m', '18. Never pr', '19. A task w'].map((l) => l.slice(0, 12)));
		expect(lines1.filter((l) => !lines2.includes(l) && !PROPOSAL_TYPES.some((t) => l.startsWith(`- ${t}:`)))).toEqual([]);
		expect(NIGHTLY_PROMPT_V2).toContain('- byGoal: for each goal in Now: what moved today, what is next, and whether anything blocks it.');
		expect(NIGHTLY_PROMPT_V2).toContain('10. Goals are set by management. Do not rename, rank, move, close or create a goal. Use goal_check and suggest_goal to raise them.');
		expect(NIGHTLY_PROMPT_V2).toContain("13. Balance each person's tomorrow between agent work and hands-on work when their goals allow it.");
	});

	it('lists every v2 proposal type, in order, and the schema names the same ones', () => {
		const listed = NIGHTLY_PROMPT_V2.split('\n').map((l) => /^- ([a-z_]+): /.exec(l)?.[1]).filter((t): t is string => !!t && (PROPOSAL_TYPES_V2 as readonly string[]).includes(t));
		expect(listed).toEqual([...PROPOSAL_TYPES_V2]);
		expect(PROPOSAL_TYPES_V2).toHaveLength(16);
		expect(SYNTHESIS_SCHEMA_V2.properties.proposals.items.properties.type.enum).toEqual([...PROPOSAL_TYPES_V2]);
		expect(SYNTHESIS_SCHEMA_V2.required).toContain('byGoal');
		for (const k of ['goalId', 'days', 'parts', 'otherTaskId', 'outcome', 'output', 'taskIds']) expect(SYNTHESIS_SCHEMA_V2.properties.proposals.items.required).toContain(k);
	});
});

describe('PRD 23 Amendment 2 (R25)', () => {
	it('nightly-v2 carries rule 19, last, before the task standard', () => {
		const rule = "19. A task with no planned person is not the owner's by default. Propose `assign` only when the notes say who will do it; otherwise leave it in <unassigned> for the morning review.";
		const at = NIGHTLY_PROMPT_V2.indexOf(`\n${rule}\n\nTask standard for any short line you write:`);
		expect(at).toBeGreaterThan(NIGHTLY_PROMPT_V2.indexOf('\n18. '));
		expect(NIGHTLY_PROMPT_V1).not.toContain('<unassigned>');
	});
});

describe('PRD 25 Amendment 1 (R20, R21)', () => {
	it('nightly-v2 carries rules 14 to 18, in order, before the task standard', () => {
		const rules = [
			'14. Size is the work in the task itself, in working days, as if one capable person did nothing else. Never stretch a size because the person is busy; the caps handle load.',
			'15. People here underestimate. Use <size_history>: if finished tasks took twice their estimate, size new ones accordingly and say so in the reason.',
			'16. Prefer small tasks. When the notes show that one task holds several separate pieces of work, propose split, not a bigger size. A good task is a day or less.',
			'17. When a meeting or note names the next step for a goal in <goals>, propose add_task with that goal and "front": true so it is the next task pulled for that goal.',
			"18. Never propose a goal's horizon or rank. A new goal is only ever a suggest_goal."
		];
		const at = rules.map((r) => NIGHTLY_PROMPT_V2.indexOf(`\n${r}\n`));
		expect(at.every((i) => i > 0)).toBe(true);
		expect([...at].sort((a, b) => a - b)).toEqual(at);
		expect(at[0]).toBeGreaterThan(NIGHTLY_PROMPT_V2.indexOf('\n13. '));
		expect(at[4]).toBeLessThan(NIGHTLY_PROMPT_V2.indexOf('Task standard for any short line you write:'));
		expect(NIGHTLY_PROMPT_V1).not.toContain('size_history');
	});
	it('the schema lets a proposal say front', () => {
		const item = SYNTHESIS_SCHEMA_V2.properties.proposals.items;
		expect(item.properties.front).toEqual({ type: 'boolean' });
		expect(item.required).toContain('front');
	});
});

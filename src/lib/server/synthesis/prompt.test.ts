/** The nightly prompt is versioned (hub PRD 18 D4): a changed word must come with a new version. */
import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { TASK_STANDARD_TEXT } from '../list/task-standard';
import { NIGHTLY_PROMPT_V1, NIGHTLY_PROMPT_VERSION, nightlySystemPrompt, PROPOSAL_TYPES, SYNTHESIS_SCHEMA } from './prompt';

describe('nightly prompt', () => {
	it('is version nightly-v1', () => {
		expect(NIGHTLY_PROMPT_VERSION).toBe('nightly-v1');
	});

	it('is the PRD text, word for word (change the text → new version, new constant, new hash)', () => {
		expect(createHash('sha256').update(NIGHTLY_PROMPT_V1).digest('hex')).toBe('12de6ede5e8eee03090dd08de7d9c14fff12ce7b9cf6937fb0f802c0e4c223f0');
		expect(NIGHTLY_PROMPT_V1.startsWith("You are the nightly synthesis for the Brevitest engineering team's work list.")).toBe(true);
		expect(NIGHTLY_PROMPT_V1.endsWith('Return only the JSON object described by the schema.')).toBe(true);
	});

	it('fills the one placeholder with the task standard', () => {
		expect(NIGHTLY_PROMPT_V1.match(/\{\{[A-Z_]+\}\}/g)).toEqual(['{{TASK_STANDARD_TEXT}}']);
		const sent = nightlySystemPrompt();
		expect(sent).toContain(TASK_STANDARD_TEXT);
		expect(sent).not.toContain('{{');
	});

	it('the schema names every proposal type the prompt lists', () => {
		for (const t of PROPOSAL_TYPES) expect(NIGHTLY_PROMPT_V1).toContain(`- ${t}:`);
		expect(SYNTHESIS_SCHEMA.properties.proposals.items.properties.type.enum).toEqual([...PROPOSAL_TYPES]);
	});
});

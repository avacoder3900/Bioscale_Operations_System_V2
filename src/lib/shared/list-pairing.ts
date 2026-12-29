/** Client-safe pairing helpers for the daily list (hub PRD 13 §6.6). */

export type WorkModeValue = 'agent' | 'hands_on' | 'either';

const AGENT_AREAS = ['bims', 'firmware', 'analysis', 'docs'];
const HANDS_ON_TAGS = ['cleaning', 'lab', 'bench', 'assembly', 'shipping'];

// PRD 14 E1: words that make the kind of work plain. Deliberately narrow: an unclear line stays 'either'.
const AGENT_WORDS =
	/\b(?:code|coding|script|scripts|refactor|firmware|pull request|unit tests?|api|endpoint|database|query|queries|cad|drawings?|schematics?|spreadsheet|sort (?:the |all |our )?(?:documents?|docs|files|folders?)|document sorting|write[- ]?up|draft (?:the |a |an )?(?:report|sop|procedure|protocol|document|doc|email|plan)|analy[sz]e (?:the )?data|data analysis|literature (?:search|review))\b/i;
const HANDS_ON_WORDS =
	/\b(?:bench|pipett\w*|assembl\w*|solder\w*|cut|drill\w*|glue\w*|sand\w*|shim|wipe\w*|clean\w*|label\w*|measure\w*|calibrat\w*|install\w*|mount\w*|torque\w*|unbox\w*|restock\w*|autoclave\w*|centrifuge\w*|incubat\w*|3d print\w*|laser cut\w*|cricut|by hand|in the lab)\b/i;

/**
 * Work mode read from an item's own words (PRD 14 E1): code, drawings and
 * document sorting suit an agent; bench work is hands-on. 'either' when the
 * text names neither kind, or both.
 */
export function workModeFromText(text: string | null | undefined): WorkModeValue {
	const t = String(text ?? '');
	const agent = AGENT_WORDS.test(t);
	const hands = HANDS_ON_WORDS.test(t);
	if (agent === hands) return 'either';
	return agent ? 'agent' : 'hands_on';
}

/**
 * Suggested work mode (R32): work in a code/analysis/docs area suits an agent;
 * routine work and bench-type tags are hands-on; then the item's own words
 * (`text`: title and description) when they make it plain; otherwise either.
 */
export function suggestWorkMode(input: { workArea?: string | null; routine?: unknown; tags?: string[] | null; text?: string | null }): WorkModeValue {
	if (input.workArea && AGENT_AREAS.includes(input.workArea)) return 'agent';
	if (input.routine) return 'hands_on';
	const tags = (input.tags ?? []).map((t) => String(t).trim().toLowerCase());
	if (tags.some((t) => HANDS_ON_TAGS.includes(t))) return 'hands_on';
	return input.text ? workModeFromText(input.text) : 'either';
}

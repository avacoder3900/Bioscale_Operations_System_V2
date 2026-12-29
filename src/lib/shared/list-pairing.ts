/** Client-safe pairing helpers for the daily list (hub PRD 13 §6.6). */

export type WorkModeValue = 'agent' | 'hands_on' | 'either';

const AGENT_AREAS = ['bims', 'firmware', 'analysis', 'docs'];
const HANDS_ON_TAGS = ['cleaning', 'lab', 'bench', 'assembly', 'shipping'];

/**
 * Suggested work mode (R32): work in a code/analysis/docs area suits an agent;
 * routine work and bench-type tags are hands-on; otherwise either.
 */
export function suggestWorkMode(input: { workArea?: string | null; routine?: unknown; tags?: string[] | null }): WorkModeValue {
	if (input.workArea && AGENT_AREAS.includes(input.workArea)) return 'agent';
	if (input.routine) return 'hands_on';
	const tags = (input.tags ?? []).map((t) => String(t).trim().toLowerCase());
	if (tags.some((t) => HANDS_ON_TAGS.includes(t))) return 'hands_on';
	return 'either';
}

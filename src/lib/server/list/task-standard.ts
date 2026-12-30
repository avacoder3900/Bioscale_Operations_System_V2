/**
 * The task standard (hub PRD 14 §2, Package A): what a good list item looks
 * like, as text for every writer (prompts, tool descriptions, people) and as
 * checks the list runs on read.
 *
 * Single source of truth. Prompts import TASK_STANDARD_TEXT; nobody pastes a
 * copy. docs/agent/TASK-STANDARD.md carries the same text for people, and a
 * unit test fails when the two drift apart.
 *
 * Pure: no database, no SvelteKit imports. Nothing here is stored — the
 * needs-detail flag is worked out each time an item is read, so old and
 * hand-typed items are covered with no migration.
 */

export const SHORT_LINE_MIN_WORDS = 3;
export const SHORT_LINE_MAX_WORDS = 9;

/** The rules, in the words every writer is given. Keep docs/agent/TASK-STANDARD.md in step (a test checks it). */
export const TASK_STANDARD_TEXT = `A good task has five parts.

1. Short line (the title): ${SHORT_LINE_MIN_WORDS} to ${SHORT_LINE_MAX_WORDS} words. It starts with a verb, or names the thing and the action. It names the specific object: the part, device number, document or experiment. A teammate who was not in the room must understand it on its own.
   - Never use "look into", "work on", "follow up", "stuff", "things", "etc", "various", or "improve" with no object.
   - No meeting-speak, no filler, no full stop at the end, no ticket-style prefix.
   - Good: "Cut aluminum shim on the Cricut", "Measure 3 structure bottoms at the rail seat", "Label finished-goods area for boxed SPUs".
   - Bad: "Shim improvements", "Look into linear rail stuff", "Follow up on ROG".
2. Description: one to three sentences in plain words. Why this exists, and anything a teammate needs to start. Not a restatement of the short line.
3. Done when: one sentence that a second person could check.
4. Size: it fits in a day or less. If it does not, it has steps.
5. Owner: a named person, or a deliberate place in Holding.

Never invent facts, numbers, names or dates that are not in the source. If the source does not say, leave that part empty: the list flags what is missing and a person fills it in.`;

export const MISSING_KINDS = ['clear_title', 'description', 'done_when', 'steps'] as const;
export type MissingKind = (typeof MISSING_KINDS)[number];

/** Chip wording, in the order the chip lists them. */
export const MISSING_LABEL: Record<MissingKind, string> = {
	clear_title: 'Clearer Title',
	description: 'Description',
	done_when: 'Done Criteria',
	steps: 'Steps'
};
/** Sentence wording, for messages ("… needs a description and done criteria"). */
export const MISSING_PHRASE: Record<MissingKind, string> = {
	clear_title: 'a clearer title',
	description: 'a description',
	done_when: 'done criteria',
	steps: 'steps'
};

/** What checkTask reads. A kanban_tasks document and a ListItem both fit. */
export type CheckableTask = {
	title?: unknown;
	description?: unknown;
	/** ListItem carries the done-when sentence here; a stored document carries it in dor.deliverable. */
	doneWhen?: unknown;
	dor?: { deliverable?: unknown } | null;
	estimateDays?: unknown;
	effortDays?: unknown;
	itemType?: unknown;
	deliverables?: unknown;
	routine?: unknown;
	review?: unknown;
	source?: unknown;
};

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const words = (s: string): string[] => s.trim().split(/\s+/).filter(Boolean);

const BANNED: { re: RegExp; why: string }[] = [
	{ re: /\blook(?:ing)?\s+into\b/i, why: 'says "look into"' },
	{ re: /\bwork(?:ing)?\s+on\b/i, why: 'says "work on"' },
	{ re: /\bfollow(?:ing)?[\s-]+up\b/i, why: 'says "follow up"' },
	{ re: /\bstuff\b/i, why: 'says "stuff"' },
	{ re: /\bthings?\b/i, why: 'says "things"' },
	{ re: /\betc\b/i, why: 'says "etc"' },
	{ re: /\bvarious\b/i, why: 'says "various"' },
	// "improve" with nothing after it to improve: "Shim improvements", "Rail seat improve".
	{ re: /\bimprov(?:e|es|ing|ement|ements)\s*$/i, why: 'says "improve" with no object' },
	// Speech, not a task line.
	{ re: /^(?:we|i|you|they|someone|somebody)\b/i, why: 'reads like speech' },
	{ re: /\b(?:need(?:s)?\s+to|should|let'?s|circle\s+back|touch\s+base|sync\s+up|take\s+a\s+look|going\s+forward|action\s+item|as\s+discussed)\b/i, why: 'uses meeting words' },
	{ re: /\b(?:just|basically|maybe|probably|kind\s+of|sort\s+of|um|uh)\b/i, why: 'has filler words' },
	{ re: /[.…]\s*$/, why: 'ends with a full stop' },
	{ re: /^\s*(?:\[[^\]]*\]|#\d+\b|(?:TASK|PRD|KB2?|JIRA|ISSUE|TODO)[-\s]?\d+\b|(?:todo|task|action item|fix|feat|chore)\s*:)/i, why: 'starts with a ticket-style prefix' }
];

/** Why a title fails the short-line rules, in plain words; empty when it passes. */
export function titleProblems(raw: unknown): string[] {
	const title = text(raw);
	if (!title) return ['is empty'];
	const out: string[] = [];
	const n = words(title).length;
	if (n < SHORT_LINE_MIN_WORDS) out.push(`is under ${SHORT_LINE_MIN_WORDS} words`);
	if (n > SHORT_LINE_MAX_WORDS) out.push(`is over ${SHORT_LINE_MAX_WORDS} words`);
	for (const b of BANNED) if (b.re.test(title)) out.push(b.why);
	return out;
}

const PROVENANCE_LINE = /^(?:Voice note \S+, recorded .*|Suggested owner: .*)$/i;

/**
 * A description without the lines the voice pipeline adds for the record
 * ("Voice note <id>, recorded …", "Suggested owner: …"). Those say where the
 * item came from, not what it is.
 */
export function descriptionBody(raw: unknown): string {
	return text(raw)
		.split('\n')
		.filter((line) => !PROVENANCE_LINE.test(line.trim()))
		.join('\n')
		.trim();
}

const same = (a: string, b: string) => a.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() === b.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** The first sentence of the description, cut to `max` characters, for the muted line under a row's title. */
export function descriptionLead(raw: unknown, title: unknown = '', max = 140): string | null {
	const body = descriptionBody(raw).replace(/\s+/g, ' ');
	if (!body) return null;
	const m = /^.*?[.!?](?=\s|$)/.exec(body);
	const first = (m ? m[0] : body).trim();
	if (!first || same(first, text(title))) return null;
	if (first.length <= max) return first;
	const head = first.slice(0, max - 1);
	const at = head.lastIndexOf(' ');
	return (at > max * 0.5 ? head.slice(0, at) : head).replace(/[\s,;:.\-–—]+$/, '') + '…';
}

/**
 * A short line from free text with no model to help: the first sentence, its
 * closing punctuation dropped, capped at nine words. Used by the no-LLM spike
 * path; the needs-detail flag then asks for whatever is still unclear.
 */
export function shortLineFrom(raw: unknown, maxWords = SHORT_LINE_MAX_WORDS): string {
	const t = text(raw).replace(/\s+/g, ' ');
	if (!t) return '';
	const m = /^.*?[.!?](?=\s|$)/.exec(t);
	const first = (m ? m[0] : t).replace(/[.!?…]+$/, '').trim();
	return words(first).slice(0, maxWords).join(' ').replace(/[\s,;:\-–—]+$/, '');
}

/** Items the standard does not apply to: generated routine work (PRD 12), review items and other system items. */
export function isExempt(task: CheckableTask | null | undefined): boolean {
	if (!task) return true;
	const routine = task.routine as { scheduleId?: unknown } | null | undefined;
	if (routine && typeof routine === 'object' && routine.scheduleId) return true;
	const review = task.review as { sessionId?: unknown } | null | undefined;
	if (review && typeof review === 'object' && review.sessionId) return true;
	return typeof task.source === 'string' && task.source.startsWith('system:');
}

export type TaskCheck = { ok: boolean; missing: MissingKind[] };

/**
 * Is the item specified well enough (PRD 14 A2)? `missing` lists what is not,
 * in a fixed order. Never stored: call it whenever an item is read.
 */
export function checkTask(task: CheckableTask | null | undefined): TaskCheck {
	if (!task || isExempt(task)) return { ok: true, missing: [] };
	const missing: MissingKind[] = [];
	const title = text(task.title);
	if (titleProblems(title).length) missing.push('clear_title');

	const body = descriptionBody(task.description);
	if (!body || same(body, title)) missing.push('description');

	if (!text(task.doneWhen) && !text(task.dor?.deliverable)) missing.push('done_when');

	const overADay = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v > 1;
	const big = overADay(task.estimateDays) || overADay(task.effortDays) || task.itemType === 'project' || task.itemType === 'milestone';
	const steps = Array.isArray(task.deliverables) ? task.deliverables.length : 0;
	if (big && steps === 0) missing.push('steps');

	return { ok: missing.length === 0, missing };
}

/** "Needs: Done Criteria, Steps" — the chip. null when nothing is missing. */
export function needsChip(missing: readonly MissingKind[]): string | null {
	return missing.length ? `Needs: ${missing.map((k) => MISSING_LABEL[k]).join(', ')}` : null;
}

/** "a description and done criteria" — for a sentence. */
export function missingPhrase(missing: readonly MissingKind[]): string {
	const parts = missing.map((k) => MISSING_PHRASE[k]);
	if (parts.length <= 1) return parts[0] ?? '';
	return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

/** The refusal Spawn gives (PRD 14 A2): names the item and what it lacks. */
export function spawnRefusal(title: unknown, missing: readonly MissingKind[]): string {
	return `“${text(title) || 'This item'}” needs ${missingPhrase(missing)} before an agent can start. Add ${missing.length > 1 ? 'them' : 'it'} on the item page, then try again.`;
}

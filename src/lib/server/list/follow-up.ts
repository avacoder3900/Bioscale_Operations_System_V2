/**
 * Follow-ups from speech (hub PRD 14 §3, Package B): the rule every voice
 * prompt is given, and the check on what a model returns.
 *
 * "Finished X, next is Y" becomes one `follow_up` action
 * `{ taskRef, title, description }`. It is applied by finishWithFollowUp() in
 * service.ts, the same function the "Done, next…" box uses.
 *
 * Pure: no database, no SvelteKit imports.
 */

/** Most follow-ups one note may carry. */
export const FOLLOW_UP_MAX = 10;

/** The rule, in the words both the end-of-day and the spike prompt are given. One copy; prompts import it. */
export const FOLLOW_UP_RULE = `Follow-ups. When the speaker says a listed task is finished and names what comes next for it ("finished X, next is Y", "X is done, now we need Y"), return one entry in followUps instead of a new task:
- taskRef: the finished task, by its taskId or number exactly as listed. Never a task that is not in the list.
- title: the short line for the next piece of work, to the task standard.
- description: the description of the standard, from what was said. null when the speaker gave nothing beyond the short line.
The list then marks the old task done, puts the new one in its place on the same person's list, under the same goal, and links the two. Use a follow-up only when the next work carries on from the finished task. Work that is new and unrelated is a new task. A task that is finished with nothing named next is not a follow-up. Do not also return the same next work as a new task.`;

/** JSON-schema fragment for the `followUps` array of a structured-output call. */
export const FOLLOW_UPS_SCHEMA = {
	type: 'array',
	items: {
		type: 'object',
		additionalProperties: false,
		required: ['taskRef', 'title', 'description'],
		properties: {
			taskRef: { type: 'string' },
			title: { type: 'string' },
			description: { anyOf: [{ type: 'string' }, { type: 'null' }] }
		}
	}
} as const;

export type FollowUp = { taskId: string; title: string; description: string | null };

/** Look a spoken reference up among tasks: an id, or a number such as TASK-184 in any case ("184" works too). */
export function refResolver(tasks: readonly { _id: unknown; trackingNumber?: unknown }[]): (ref: string) => string | null {
	const byId = new Map(tasks.map((t) => [String(t._id), String(t._id)]));
	const byNumber = new Map(tasks.filter((t) => t.trackingNumber).map((t) => [String(t.trackingNumber).toUpperCase(), String(t._id)]));
	return (ref) => {
		const key = ref.trim();
		if (!key) return null;
		return byId.get(key) ?? byNumber.get(key.toUpperCase()) ?? (/^\d+$/.test(key) ? (byNumber.get(`TASK-${key}`) ?? null) : null);
	};
}

/**
 * Coerce a model's `followUps` into clean actions. A reference `resolve` does
 * not know is dropped and reported in `unresolved`: an id the model made up is
 * never trusted. The same next step for the same task is kept once.
 */
export function sanitizeFollowUps(
	raw: unknown,
	resolve: (ref: string) => string | null,
	max: number = FOLLOW_UP_MAX
): { followUps: FollowUp[]; unresolved: string[] } {
	const followUps: FollowUp[] = [];
	const unresolved: string[] = [];
	const seen = new Set<string>();
	for (const f of Array.isArray(raw) ? raw : []) {
		if (followUps.length >= max) break;
		const title = typeof f?.title === 'string' ? f.title.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
		if (!title) continue;
		const ref = typeof f.taskRef === 'string' ? f.taskRef : typeof f.taskId === 'string' ? f.taskId : '';
		const taskId = resolve(ref);
		if (!taskId) {
			unresolved.push(`A follow-up (“${title}”) pointed at a task that is not on the list (${ref.trim().slice(0, 40) || 'no reference'}).`);
			continue;
		}
		const key = `${taskId}|${title.toLowerCase()}`;
		if (seen.has(key)) continue;
		seen.add(key);
		followUps.push({
			taskId,
			title,
			description: typeof f.description === 'string' && f.description.trim() ? f.description.trim().slice(0, 2000) : null
		});
	}
	return { followUps, unresolved };
}

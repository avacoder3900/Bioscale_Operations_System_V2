/**
 * Onboarding goals — the rules, with no database in them (hub PRD 14 §5 D2).
 * Three free-text fields per person and a dated revision for every save that
 * changes something. Stored on the user document (`users.goals`).
 */

export const GOAL_FIELDS = ['strengths', 'weaknesses', 'growth'] as const;
export type GoalField = (typeof GOAL_FIELDS)[number];
export type GoalText = Record<GoalField, string>;

export const GOAL_TEXT_MAX = 4000;
export const GOAL_REVISIONS_MAX = 100;
/** Tag on a normal list item that marks a practice sprint. */
export const PRACTICE_TAG = 'practice';

export type GoalRevision = GoalText & { _id?: string; savedAt: Date | string; savedBy: string };
export type StoredGoals = Partial<GoalText> & { updatedAt?: Date | string | null; revisions?: GoalRevision[] };

export function cleanGoalText(input: Partial<Record<GoalField, unknown>> | null | undefined): GoalText {
	const out = {} as GoalText;
	for (const f of GOAL_FIELDS) {
		const v = input?.[f];
		out[f] = typeof v === 'string' ? v.replace(/\r\n/g, '\n').trim().slice(0, GOAL_TEXT_MAX) : '';
	}
	return out;
}

export function sameGoals(a: Partial<GoalText> | null | undefined, b: GoalText): boolean {
	return GOAL_FIELDS.every((f) => (a?.[f] ?? '') === b[f]);
}

/**
 * The goals to store after a save, or null when nothing changed. The new text
 * becomes the current text and is added as a revision, newest last; the oldest
 * revisions fall off past the cap.
 */
export function applyGoalSave(
	existing: StoredGoals | null | undefined,
	input: Partial<Record<GoalField, unknown>>,
	savedBy: string,
	now: Date,
	newId: () => string
): (GoalText & { updatedAt: Date; revisions: GoalRevision[] }) | null {
	const next = cleanGoalText(input);
	if (sameGoals(existing, next)) return null;
	const revisions = [...(existing?.revisions ?? []), { _id: newId(), ...next, savedAt: now, savedBy }].slice(-GOAL_REVISIONS_MAX);
	return { ...next, updatedAt: now, revisions };
}

/** Own goals: read and edit. A manager: read everyone's. Anyone else: nothing. */
export function goalAccess(viewerId: string, ownerId: string, viewerIsManager: boolean): { canRead: boolean; canEdit: boolean } {
	const own = !!viewerId && viewerId === ownerId;
	return { canRead: own || viewerIsManager, canEdit: own };
}

/** Estimate for a practice sprint, in working days: a positive number up to 30, to the nearest quarter day. Null when it is not one. */
export function cleanEstimateDays(raw: unknown): number | null {
	const n = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
	if (!Number.isFinite(n) || n <= 0 || n > 30) return null;
	return Math.max(0.25, Math.round(n * 4) / 4);
}

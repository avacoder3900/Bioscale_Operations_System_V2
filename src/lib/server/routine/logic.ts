/**
 * Routine work — the rules, with no database in them (hub PRD 12 §6.1–6.2).
 *
 * `runGenerate` is the whole generator written against a small store
 * interface; generate.ts binds it to Mongo, the unit tests bind it to memory.
 */
import { isValidKey } from '$lib/server/cleaning/recurrence';

export type RoutineKind = 'cleaning' | 'pm' | 'supply';
export type RoutineActor = { _id: string; username: string };

export type AwayEntry = { _id?: string; userId: string; from: string; to: string; note?: string | null };
export type RosterState = { id: string; memberIds: string[]; cursor: number; away: AwayEntry[] };

/** One thing that is due on a day, whatever kind of schedule it came from. */
export type DueOccurrence = {
	scheduleId: string;
	occurrenceDate: string;
	title: string;
	description: string;
	fixedOwnerId: string | null;
	tags: string[];
	/** Sort keys (R3): area order, area name, schedule title, id. */
	sort: [number, string, string, string];
	/**
	 * False for signals that stay true until someone acts (a usage counter, a
	 * calibration with no record, a supply target below its reorder point): while
	 * their item is open nothing is re-dated and no "Missed" record is written.
	 * Calendar schedules leave this unset and roll over (R12).
	 */
	rollOver?: boolean;
	/** Shown as the item's due date when it differs from the occurrence date (calibration lead time). */
	dueDate?: string;
	/** Overrides the default `<kind>:<scheduleId>` (supply keeps the board's `standing:<id>`). */
	sourceRef?: string;
};

export type GenerateResult = { created: number; skipped: number; redated: number; toHolding: number; errors: string[] };

export type NewRoutineItem = {
	title: string;
	description: string;
	assigneeId: string | null;
	tags: string[];
	workMode: 'hands_on';
	dueDate: string;
	routine: { kind: RoutineKind; scheduleId: string; occurrenceDate: string };
	source: string;
	sourceRef: string;
};

export interface GenerateStore {
	today(): string;
	/** Everything due on `dateKey` for this kind. Order does not matter; runGenerate sorts. */
	dueOccurrences(dateKey: string): Promise<DueOccurrence[]>;
	itemExists(scheduleId: string, occurrenceDate: string): Promise<boolean>;
	recordExists(scheduleId: string, occurrenceDate: string): Promise<boolean>;
	/** The open item for this schedule dated some other day, if there is one. */
	openItemFor(scheduleId: string, notDate: string): Promise<{ id: string; occurrenceDate: string } | null>;
	/** R12: write the "Missed" skip for the old date and move the open item to `to`. */
	redate(item: { id: string; occurrenceDate: string }, occ: DueOccurrence, to: string): Promise<void>;
	roster(): Promise<RosterState | null>;
	/** Atomic $inc; returns the cursor value from before the increment. */
	advanceCursor(rosterId: string): Promise<number>;
	isActiveUser(userId: string): Promise<boolean>;
	/** 'duplicate' when the unique index (or the list service's own check) says it exists. */
	createItem(input: NewRoutineItem, actor: RoutineActor): Promise<'created' | 'duplicate'>;
}

export const FUTURE_DAY_MESSAGE = 'Cannot generate routine work for a future day.';

export function isAwayOn(away: AwayEntry[] | undefined, userId: string, dateKey: string): boolean {
	return (away ?? []).some((a) => a.userId === userId && a.from <= dateKey && dateKey <= a.to);
}

export function compareOccurrences(a: DueOccurrence, b: DueOccurrence): number {
	return (
		a.sort[0] - b.sort[0] ||
		a.sort[1].localeCompare(b.sort[1]) ||
		a.sort[2].localeCompare(b.sort[2]) ||
		a.sort[3].localeCompare(b.sort[3])
	);
}

/**
 * The next `count` people the cursor will reach, passing over anyone for whom
 * `skip` is true (away today, inactive). Read-only: nothing moves.
 */
export function nextUp(memberIds: string[], cursor: number, skip: (userId: string) => boolean, count = 3): string[] {
	const n = memberIds.length;
	const out: string[] = [];
	if (!n) return out;
	const available = memberIds.filter((id) => !skip(id)).length;
	if (!available) return out;
	for (let i = 0; out.length < count && i < n * count; i++) {
		const id = memberIds[(((cursor + i) % n) + n) % n];
		if (!skip(id)) out.push(id);
	}
	return out;
}

/**
 * R6–R8: take turns off the roster until someone is available. Every look at a
 * candidate moves the cursor, so a passed-over person gets no make-up turn (R9).
 * Returns null when nobody can take it (→ holding).
 */
export async function pickFromRoster(store: GenerateStore, dateKey: string, activeCache: Map<string, boolean>): Promise<string | null> {
	const roster = await store.roster();
	const n = roster?.memberIds.length ?? 0;
	if (!roster || !n) return null;
	for (let tries = 0; tries < n; tries++) {
		const cursor = await store.advanceCursor(roster.id);
		const candidate = roster.memberIds[((cursor % n) + n) % n];
		if (isAwayOn(roster.away, candidate, dateKey)) continue;
		if (!(await isActive(store, candidate, activeCache))) continue;
		return candidate;
	}
	return null;
}

async function isActive(store: GenerateStore, userId: string, cache: Map<string, boolean>): Promise<boolean> {
	if (!cache.has(userId)) cache.set(userId, await store.isActiveUser(userId));
	return cache.get(userId)!;
}

export async function runGenerate(store: GenerateStore, kind: RoutineKind, dateKey: string, actor: RoutineActor): Promise<GenerateResult> {
	// R1
	if (!isValidKey(dateKey)) throw new Error('Routine work needs a day as YYYY-MM-DD.');
	if (dateKey > store.today()) throw new Error(FUTURE_DAY_MESSAGE);

	const result: GenerateResult = { created: 0, skipped: 0, redated: 0, toHolding: 0, errors: [] };
	const due = (await store.dueOccurrences(dateKey)).sort(compareOccurrences); // R2, R3
	const activeCache = new Map<string, boolean>();

	for (const occ of due) {
		try {
			// The occurrence date is the run day for calendar schedules; a calibration
			// lead date may be earlier. It is never later than the run day.
			const date = isValidKey(occ.occurrenceDate) && occ.occurrenceDate <= dateKey ? occ.occurrenceDate : dateKey;

			// R4.1 already generated; R4.2 already signed off or skipped on the cleaning page.
			if (await store.itemExists(occ.scheduleId, date)) { result.skipped++; continue; }
			if (await store.recordExists(occ.scheduleId, date)) { result.skipped++; continue; }

			// R4.3 / R14: never a second open item for one schedule.
			const open = await store.openItemFor(occ.scheduleId, date);
			if (open) {
				if (occ.rollOver !== false && open.occurrenceDate < date) {
					await store.redate(open, occ, date);
					result.redated++;
				} else {
					// A standing signal whose item is still open, or a past day generated
					// while a newer item is already open.
					result.skipped++;
				}
				continue;
			}

			// R5: a fixed, active person takes it and the roster does not move.
			let ownerId: string | null = null;
			if (occ.fixedOwnerId && (await isActive(store, occ.fixedOwnerId, activeCache))) ownerId = occ.fixedOwnerId;
			else ownerId = await pickFromRoster(store, dateKey, activeCache);

			const outcome = await store.createItem(
				{
					title: occ.title,
					description: occ.description,
					assigneeId: ownerId,
					tags: occ.tags,
					workMode: 'hands_on',
					dueDate: occ.dueDate ?? date,
					routine: { kind, scheduleId: occ.scheduleId, occurrenceDate: date },
					source: `routine:${kind}`,
					sourceRef: occ.sourceRef ?? `${kind}:${occ.scheduleId}`
				},
				actor
			);
			if (outcome === 'duplicate') { result.skipped++; continue; }
			result.created++;
			if (!ownerId) result.toHolding++; // R8
		} catch (err: any) {
			result.errors.push(`${occ.title}: ${err?.message ?? String(err)}`);
		}
	}
	return result;
}

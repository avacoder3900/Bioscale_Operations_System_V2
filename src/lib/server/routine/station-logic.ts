/**
 * Workstation cleaning — the rules, with no database in them (hub PRD 14 §5 D1).
 *
 * A station is a cleaning schedule with `rotation: 'one_per_person'`. Each
 * working day every available person on the cleaning roster gets one station,
 * and the stations move along by one each day. Nothing is stored for the
 * rotation: the day decides it, so a second run for the same day gives the same
 * answer. stations.ts is the Mongo side.
 */

export type RotationMode = 'one_per_person' | 'everyone';
export const ROTATION_MODES: RotationMode[] = ['one_per_person', 'everyone'];

/** Used for the chemistry bench when the station has no list of its own. */
export const CHEMISTRY_BENCH_USERNAMES = ['jacob', 'andres', 'rachel'];

export const CHECKLIST_MAX_LINES = 20;
export const CHECKLIST_LINE_MAX = 200;

export type StationSlot = {
	id: string;
	number: number;
	/** User ids that may clean it; null = anyone. */
	allowedUserIds: string[] | null;
};

/** A station whose earlier item is still open: it stays with that person (null = holding). */
export type CarriedStation = { stationId: string; userId: string | null };

export type StationAssignment = { stationId: string; userId: string };

const DAY_MS = 86_400_000;
const ANCHOR_MONDAY = Date.UTC(2026, 0, 5);

/**
 * Working days (Monday to Friday) since a fixed Monday. Goes up by one each
 * working day; a Saturday or Sunday has the following Monday's number.
 */
export function workingDayIndex(dateKey: string): number {
	const [y, m, d] = dateKey.split('-').map(Number);
	const days = Math.round((Date.UTC(y, m - 1, d) - ANCHOR_MONDAY) / DAY_MS);
	const weeks = Math.floor(days / 7);
	const rest = days - weeks * 7;
	return weeks * 5 + Math.min(rest, 5);
}

const mod = (a: number, n: number) => ((a % n) + n) % n;

/**
 * One station per person, one person per station.
 *
 * - `rosterIds` is the whole roster in turn order; `isAvailable` says who can
 *   work today (active, not away). A person's place on the roster, not their
 *   place among today's available people, decides their station, so someone
 *   being away does not shuffle everyone else.
 * - Person i starts at station (i + dayIndex) and takes the first free station
 *   from there that they are allowed on.
 * - People are served starting from a different person each day, so when there
 *   are more people than stations the ones left without a station change daily.
 * - A carried station is taken, and so is the person who still has it.
 */
export function assignStations(
	stations: StationSlot[],
	rosterIds: string[],
	isAvailable: (userId: string) => boolean,
	dayIndex: number,
	carried: CarriedStation[] = []
): StationAssignment[] {
	const slots = [...stations].sort((a, b) => a.number - b.number || a.id.localeCompare(b.id));
	const s = slots.length;
	const n = rosterIds.length;
	if (!s || !n) return [];

	const takenStations = new Set(carried.map((c) => c.stationId));
	const busyPeople = new Set(carried.map((c) => c.userId).filter((u): u is string => !!u));
	const out: StationAssignment[] = [];

	for (let k = 0; k < n; k++) {
		const i = mod(dayIndex + k, n);
		const userId = rosterIds[i];
		if (busyPeople.has(userId) || !isAvailable(userId)) continue;
		const start = mod(i + dayIndex, s);
		for (let j = 0; j < s; j++) {
			const slot = slots[mod(start + j, s)];
			if (takenStations.has(slot.id)) continue;
			if (slot.allowedUserIds && !slot.allowedUserIds.includes(userId)) continue;
			takenStations.add(slot.id);
			busyPeople.add(userId);
			out.push({ stationId: slot.id, userId });
			break;
		}
	}
	return out;
}

/** Usernames, lower case, no blanks, no repeats. Accepts a list or comma / space separated text. */
export function cleanUsernames(raw: unknown): string[] {
	const list: unknown[] = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[\s,;]+/) : [];
	const out: string[] = [];
	for (const v of list) {
		if (typeof v !== 'string') continue;
		const u = v.trim().replace(/^@/, '').toLowerCase();
		if (u && !out.includes(u)) out.push(u);
	}
	return out;
}

/**
 * Who may clean a station: its own list when it has one; otherwise, when it is
 * the station set as the chemistry bench, the chemistry bench people; otherwise
 * anyone (null).
 */
export function allowedUsernamesFor(
	station: { stationNumber?: number | null; allowedUsernames?: string[] | null },
	chemistryBenchStation: number | null | undefined
): string[] | null {
	const own = cleanUsernames(station.allowedUsernames ?? []);
	if (own.length) return own;
	if (chemistryBenchStation != null && Number(station.stationNumber) === Number(chemistryBenchStation)) return [...CHEMISTRY_BENCH_USERNAMES];
	return null;
}

/** Checklist lines from a text box (one per line) or a list: trimmed, bullets removed, capped. */
export function cleanChecklist(raw: unknown): string[] {
	const list: unknown[] = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/\r?\n/) : [];
	const out: string[] = [];
	for (const v of list) {
		if (typeof v !== 'string') continue;
		const line = v.replace(/^\s*(?:[-*•]|\[[ xX]?\])\s*/, '').trim().slice(0, CHECKLIST_LINE_MAX);
		if (line) out.push(line);
		if (out.length === CHECKLIST_MAX_LINES) break;
	}
	return out;
}

/** A photo link we are willing to show: https, or a path on this site. Anything else is refused (null). */
export function cleanPhotoUrl(raw: unknown): string | null {
	const v = typeof raw === 'string' ? raw.trim() : '';
	if (!v || v.length > 1000) return null;
	if (/^https:\/\/[^\s"'<>]+$/i.test(v)) return v;
	if (/^\/[^\s"'<>/][^\s"'<>]*$/.test(v)) return v;
	return null;
}

export function stationItemTitle(s: { title: string; label?: string | null; rotation?: string | null }): string {
	const label = (s.label ?? '').trim();
	const base = s.rotation === 'one_per_person' ? `Clean ${s.title}` : s.title;
	return label ? `${base} — ${label}` : base;
}

/** What the daily item says: instructions, the checklist, the photo link, then the schedule and the day. */
export function stationDescription(
	s: { instructions?: string | null; checklist?: string[] | null; photoUrl?: string | null },
	frequencyText: string,
	dateKey: string
): string {
	const checklist = cleanChecklist(s.checklist ?? []);
	const photo = cleanPhotoUrl(s.photoUrl);
	return [
		(s.instructions ?? '').trim(),
		checklist.length ? ['Checklist:', ...checklist.map((c) => `- ${c}`)].join('\n') : '',
		photo ? `Photo of the clean state: ${photo}` : '',
		frequencyText ? `Schedule: ${frequencyText}` : '',
		`Due ${dateKey}`
	]
		.filter(Boolean)
		.join('\n');
}

/** 'everyone' schedules make one item per person; the person is part of the item's schedule id. */
export function perPersonScheduleId(scheduleId: string, userId: string): string {
	return `${scheduleId}@${userId}`;
}

/** The schedule behind an item's schedule id (drops the per-person part). */
export function baseScheduleId(scheduleId: string): string {
	const at = scheduleId.indexOf('@');
	return at === -1 ? scheduleId : scheduleId.slice(0, at);
}

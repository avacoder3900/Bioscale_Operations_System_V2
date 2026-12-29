/**
 * Hub PRD 06 §6.9: the weekly table behind the gift-card incentive.
 * Per person, per week (Monday–Sunday, lab time, 4 a.m. cutoff): notes,
 * minutes, words, tasks created, and the weekdays with an end-of-day note.
 * No score and no rank — a person reads the table and decides.
 *
 * weekMetrics() is pure (unit-tested); loadWeekMetrics() reads the database.
 */
import { connectDB, VoiceMemo, KanbanTask, User } from '$lib/server/db';
import { addDays, labDay, mondayOf, weekdays } from './checkin';
import { countWords } from './parse';
import { SERVICE_USERNAME } from './ingest';

export const COUNTED_KINDS = ['spike', 'meeting', 'eod'] as const;
export const SHORT_NOTE_WORDS = 20;
export const WORDS_PER_MINUTE = 150;

export interface MetricMemo {
	_id?: string;
	kind: string;
	speaker?: { _id?: string; username?: string } | null;
	needsPerson?: boolean;
	recordedAt: Date | string;
	sourceDeletedAt?: Date | string | null;
	transcript?: string | null;
	wordCount?: number | null;
	durationSec?: number | null;
	tasksCreated?: number | null;
	createdTaskIds?: string[];
}

export interface MetricRow {
	username: string;
	notes: number;
	/** Sum of durationSec / 60; a note without a duration counts words / 150. One decimal. */
	minutes: number;
	/** At least one note in `minutes` was estimated from its words. */
	minutesEstimated: boolean;
	words: number;
	tasksCreated: number;
	/** Monday–Friday lab days with at least one EOD note. */
	eodDays: number;
	byKind: { spike: number; meeting: number; eod: number };
	medianWords: number;
	/** Created items that are not dropped today. */
	kept: number;
	/** Notes under 20 words (counted, but shown). */
	short: number;
	/** Notes whose transcript repeats an earlier note by the same person. */
	duplicates: number;
	memoIds: string[];
}

const median = (xs: number[]) => {
	if (!xs.length) return 0;
	const s = [...xs].sort((a, b) => a - b);
	const mid = s.length >> 1;
	return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
};

/** Does this note count for a person's metrics (R39)? */
export function counts(m: MetricMemo): boolean {
	return (
		(COUNTED_KINDS as readonly string[]).includes(m.kind) &&
		!m.sourceDeletedAt &&
		!m.needsPerson &&
		!!m.speaker?.username &&
		m.speaker.username !== SERVICE_USERNAME
	);
}

export function weekMetrics(memos: MetricMemo[], monday: string, droppedTaskIds: Set<string> = new Set()): MetricRow[] {
	const week = [0, 1, 2, 3, 4, 5, 6].map((i) => addDays(monday, i));
	const workdays = weekdays(monday);
	const acc = new Map<string, { row: MetricRow; words: number[]; raw: number; eod: Set<string>; seen: Set<string> }>();

	for (const m of memos) {
		if (!counts(m)) continue;
		const day = labDay(m.recordedAt);
		if (!week.includes(day)) continue;
		const who = m.speaker!.username!;
		let a = acc.get(who);
		if (!a) {
			a = {
				row: {
					username: who,
					notes: 0,
					minutes: 0,
					minutesEstimated: false,
					words: 0,
					tasksCreated: 0,
					eodDays: 0,
					byKind: { spike: 0, meeting: 0, eod: 0 },
					medianWords: 0,
					kept: 0,
					short: 0,
					duplicates: 0,
					memoIds: []
				},
				words: [],
				raw: 0,
				eod: new Set(),
				seen: new Set()
			};
			acc.set(who, a);
		}
		const words = typeof m.wordCount === 'number' ? m.wordCount : countWords(m.transcript);
		const r = a.row;
		r.notes++;
		r.words += words;
		a.words.push(words);
		if (typeof m.durationSec === 'number') a.raw += m.durationSec / 60;
		else {
			a.raw += words / WORDS_PER_MINUTE;
			r.minutesEstimated = true;
		}
		const made = m.createdTaskIds?.length ?? m.tasksCreated ?? 0;
		r.tasksCreated += typeof m.tasksCreated === 'number' ? m.tasksCreated : made;
		r.kept += (m.createdTaskIds ?? []).filter((id) => !droppedTaskIds.has(id)).length;
		r.byKind[m.kind as 'spike' | 'meeting' | 'eod']++;
		if (words < SHORT_NOTE_WORDS) r.short++;
		const text = (m.transcript ?? '').trim().toLowerCase();
		if (text) {
			if (a.seen.has(text)) r.duplicates++;
			a.seen.add(text);
		}
		if (m.kind === 'eod' && workdays.includes(day)) a.eod.add(day);
		if (m._id) r.memoIds.push(String(m._id));
	}

	return [...acc.values()]
		.map((a) => ({ ...a.row, minutes: Math.round(a.raw * 10) / 10, medianWords: median(a.words), eodDays: a.eod.size }))
		.sort((x, y) => x.username.localeCompare(y.username));
}

/** Monday of the week to show: the given day's week, or this week. */
export function weekOf(day?: string | null, now: Date = new Date()): string {
	return mondayOf(day && /^\d{4}-\d{2}-\d{2}$/.test(day) && !isNaN(new Date(`${day}T12:00:00Z`).getTime()) ? day : labDay(now));
}

export async function loadWeekMetrics(week?: string | null) {
	await connectDB();
	const monday = weekOf(week);
	// A day either side covers the timezone offset and the 4 a.m. cutoff.
	const memos: any[] = await VoiceMemo.find({
		kind: { $in: COUNTED_KINDS },
		sourceDeletedAt: null,
		recordedAt: { $gte: new Date(`${addDays(monday, -1)}T00:00:00Z`), $lte: new Date(`${addDays(monday, 8)}T23:59:59Z`) }
	})
		.select('kind speaker needsPerson recordedAt sourceDeletedAt transcript wordCount durationSec tasksCreated createdTaskIds')
		.lean();
	const ids = [...new Set(memos.flatMap((m) => m.createdTaskIds ?? []))];
	const dropped: any[] = ids.length
		? await KanbanTask.find({ _id: { $in: ids }, $or: [{ listStatus: 'dropped' }, { status: 'declined' }] }).select('_id').lean()
		: [];
	const rows = weekMetrics(memos, monday, new Set(dropped.map((t) => String(t._id))));
	const users: any[] = await User.find({ username: { $in: rows.map((r) => r.username) } }).select('username firstName lastName').lean();
	const names = new Map(users.map((u) => [u.username, [u.firstName, u.lastName].filter(Boolean).join(' ') || u.username]));
	return {
		week: { monday, sunday: addDays(monday, 6) },
		rows: rows.map((r) => ({ ...r, user: { username: r.username, name: names.get(r.username) ?? r.username } }))
	};
}

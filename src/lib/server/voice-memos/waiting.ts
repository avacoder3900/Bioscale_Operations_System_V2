/**
 * Hub PRD 06 §8 — what the Voice package supplies to /list:
 *
 *   loadWaiting()      the "Waiting for you" strip: end-of-day changes to other
 *                      people's items that this person may decide (they spoke
 *                      the note, or they own the item), and the things the
 *                      parser could not place in their own notes (R36).
 *   dismissUnresolved() hides those unresolved lines.
 *   eodReminder()      R46: on the roster and no end-of-day note for the
 *                      previous working day.
 */
import { connectDB, KanbanMemo, VoiceMemo } from '$lib/server/db';
import { getKanbanPolicy } from '$lib/server/kanban/policy';
import { addDays, labDay } from './checkin';
import { heldOps } from './inbox';
import { SERVICE_USERNAME } from './ingest';
import { VoiceError } from './effects';

type Viewer = { _id: string; username: string; isAdmin?: boolean };

export async function loadWaiting(viewer: Viewer, now: Date = new Date()) {
	await connectDB();
	const plans: any[] = await KanbanMemo.find({ status: 'partly_applied', voiceMemoId: { $ne: null } })
		.select('_id voiceMemoId speaker results appliedAt createdAt memoDate')
		.sort({ createdAt: -1 })
		.limit(100)
		.lean();
	const pending = plans.flatMap((km) =>
		heldOps(km, now)
			.filter((op) => op.state === 'pending' || op.state === 'failed')
			.filter((op) => String(km.speaker?._id ?? '') === viewer._id || op.ownerId === viewer._id)
			.map((op) => ({
				...op,
				voiceMemoId: String(km.voiceMemoId),
				speaker: (km.speaker?.username ?? null) as string | null,
				/** The viewer spoke the note (true) or owns the item (false). */
				mine: String(km.speaker?._id ?? '') === viewer._id,
				recordedAt: km.memoDate ?? km.createdAt
			}))
	);

	const notes: any[] = await VoiceMemo.find({
		'speaker._id': viewer._id,
		kind: 'eod',
		needsPerson: { $ne: true },
		'effects.unresolved.0': { $exists: true },
		'effects.unresolvedDismissedAt': null
	})
		.select('_id title recordedAt effects.unresolved')
		.sort({ recordedAt: -1 })
		.limit(10)
		.lean();
	const unresolved = notes.map((m) => ({
		memoId: String(m._id),
		title: (m.title ?? null) as string | null,
		recordedAt: m.recordedAt,
		lines: (m.effects?.unresolved ?? []) as string[]
	}));
	return { pending, unresolved };
}

/** The speaker (or an admin) has read the lines the parser could not place. */
export async function dismissUnresolved(memoId: string, viewer: Viewer) {
	await connectDB();
	const memo: any = await VoiceMemo.findById(memoId).select('_id speaker').lean();
	if (!memo) throw new VoiceError('Voice note not found', 404);
	if (!viewer.isAdmin && String(memo.speaker?._id ?? '') !== viewer._id) throw new VoiceError('Only the speaker or an admin can dismiss this', 403);
	await VoiceMemo.updateOne({ _id: memoId }, { $set: { 'effects.unresolvedDismissedAt': new Date(), 'effects.unresolvedDismissedBy': viewer.username } });
	return { ok: true };
}

/** The working day (Mon–Fri) before `day`. */
export function previousWorkday(day: string): string {
	let d = addDays(day, -1);
	for (;;) {
		const dow = new Date(`${d}T12:00:00Z`).getUTCDay();
		if (dow !== 0 && dow !== 6) return d;
		d = addDays(d, -1);
	}
}

export const weekdayName = (day: string) => new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });

/** R46. `show` is true only for a person on the roster with no EOD note for the previous working day. */
export async function eodReminder(viewer: Viewer, now: Date = new Date()) {
	await connectDB();
	const day = previousWorkday(labDay(now));
	const weekday = weekdayName(day);
	const none = { show: false, day, weekday, message: null as string | null };
	if (viewer.username === SERVICE_USERNAME) return none;
	const policy: any = await getKanbanPolicy().catch(() => null);
	if (!(policy?.eodRoster ?? []).includes(viewer.username)) return none;
	// A day either side covers the timezone offset and the 4 a.m. cutoff.
	const notes: any[] = await VoiceMemo.find({
		kind: 'eod',
		sourceDeletedAt: null,
		needsPerson: { $ne: true },
		'speaker.username': viewer.username,
		recordedAt: { $gte: new Date(`${addDays(day, -1)}T00:00:00Z`), $lte: new Date(`${addDays(day, 2)}T23:59:59Z`) }
	})
		.select('recordedAt')
		.lean();
	if (notes.some((m) => labDay(m.recordedAt) === day)) return none;
	return { show: true, day, weekday, message: `No end-of-day note for ${weekday}.` };
}

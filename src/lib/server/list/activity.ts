/**
 * What the systems saw for one person on one lab day (hub PRD 14 §6 E2–E3):
 * the receipts of agent sessions that ended, and counts of their changes in
 * BIMS from the audit log. Read-only. Used by the person's list page and by
 * the end-of-day parser's context. No page views and no time tracking.
 */
import { connectDB, AgentSession, AuditLog, User } from '$lib/server/db';
import { dateKey } from '$lib/server/cleaning/recurrence';
import { mapSession } from '$lib/server/hub/sessions';
import {
	ACTIVITY_TABLES,
	activityLine,
	countByArea,
	dayContextText,
	labDayRange,
	type DayActivity,
	type SessionLike
} from './activity-logic.js';

export type { DayActivity } from './activity-logic.js';

/** Rows read for one person-day; a day past this is counted up to here. */
export const ACTIVITY_ROW_LIMIT = 5000;

type Who = { _id: string; username: string };

async function person(userId: string): Promise<Who | null> {
	const u: any = await User.findById(String(userId ?? '')).select('_id username').lean();
	return u ? { _id: String(u._id), username: String(u.username ?? '') } : null;
}

/**
 * Counts of a person's BIMS changes on a lab day, by area, from the audit log
 * (E3). Audit rows name who made the change in `changedBy`: mostly the
 * username, in older code the user id; both are matched.
 */
export async function getDayActivity(userId: string, day: string = dateKey(new Date())): Promise<DayActivity> {
	await connectDB();
	const who = await person(userId);
	const empty = countByArea([]);
	if (!who) return { userId: String(userId ?? ''), day, areas: empty, total: 0, text: null };
	const { start, end } = labDayRange(day);
	const rows = (await AuditLog.find({
		changedBy: { $in: [who.username, who._id].filter(Boolean) },
		changedAt: { $gte: start, $lt: end },
		tableName: { $in: ACTIVITY_TABLES }
	})
		.select('tableName recordId')
		.limit(ACTIVITY_ROW_LIMIT)
		.lean()) as any[];
	const areas = countByArea(rows);
	const lead = day === dateKey(new Date()) ? 'Today in BIMS' : `In BIMS on ${day}`;
	return { userId: who._id, day, areas, total: rows.length, text: activityLine(areas, lead) };
}

/** Agent sessions that ended on a lab day and were asked for by, or run for, this person; newest first (E2). */
export async function getDayReceipts(userId: string, day: string = dateKey(new Date())): Promise<SessionLike[]> {
	await connectDB();
	const uid = String(userId ?? '');
	if (!uid) return [];
	const { start, end } = labDayRange(day);
	const rows = (await AgentSession.find({
		$or: [{ 'requestedBy._id': uid }, { 'forUser._id': uid }],
		endedAt: { $gte: start, $lt: end },
		receipt: { $ne: null }
	})
		.select('-startPackage')
		.sort({ endedAt: -1 })
		.limit(30)
		.lean()) as any[];
	return rows.map((r) => mapSession(r) as SessionLike);
}

/**
 * The block the end-of-day parser is given about the speaker's day: receipts
 * and the one-line BIMS summary. Never throws — a memo is parsed with or
 * without it — and is '' when there is nothing to say.
 */
export async function eodDayContext(speaker: { _id?: string | null; username: string }, day: string): Promise<string> {
	try {
		await connectDB();
		let uid = speaker._id ? String(speaker._id) : '';
		if (!uid && speaker.username) {
			const u: any = await User.findOne({ username: speaker.username }).select('_id').lean();
			uid = u ? String(u._id) : '';
		}
		if (!uid) return '';
		const [receipts, activity] = await Promise.all([getDayReceipts(uid, day), getDayActivity(uid, day)]);
		return dayContextText({ username: speaker.username, day, receipts, activity: activityLine(activity.areas, 'In BIMS that day') });
	} catch (err) {
		console.error('[list] day context for the end-of-day parser unavailable', err);
		return '';
	}
}

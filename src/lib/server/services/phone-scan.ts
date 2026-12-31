/**
 * Phone Scanner relay (see models/phone-scan.ts). The phone and the computer
 * are tied together by the login: a scan sent from a phone reaches only a
 * computer logged in as the same person, and only one tab takes each scan.
 * A phone paired with a tab (it scanned that tab's Pair Phone QR code) reaches
 * that tab and no other; pairing never crosses from one login to another.
 * The site runs on short-lived server functions, so the computer asks for new
 * scans about once a second instead of holding a connection open.
 */
import { connectDB, PhoneScanEvent, PhoneScanListener, generateId } from '$lib/server/db';

/** A listener that has not asked for this long is treated as gone. */
export const LISTENER_FRESH_MS = 6000;
/** A scan nobody took within this long is dropped instead of landing late in some other box. */
const SCAN_FRESH_MS = 20000;
const MAX_CODE = 512;
const MAX_TAB = 64;

export interface PhoneListener { path: string; title: string; field: string }

let indexes: Promise<void> | null = null;
/** Indexes are not built on boot (PERF-01 BM-05); these two collections build their own, once per process. */
function ensureIndexes(): Promise<void> {
	indexes ??= Promise.all([PhoneScanEvent.createIndexes(), PhoneScanListener.createIndexes()])
		.then(() => undefined)
		.catch((err: unknown) => {
			indexes = null;
			console.error('[phone-scan] index build failed:', err);
		});
	return indexes as Promise<void>;
}

const clip = (v: unknown, max: number) => String(v ?? '').trim().slice(0, max);
const tabRowId = (userId: string, tabId: string) => `${userId}:${tabId}`;

/** A tab id as the phone or the computer sent it, or '' when it is not one. */
export function cleanTabId(v: unknown): string {
	const tab = clip(v, MAX_TAB);
	return /^[A-Za-z0-9]{6,64}$/.test(tab) ? tab : '';
}

/**
 * The computer that is listening for this person right now, or null. With a
 * tab id (a paired phone) only that tab counts.
 */
export async function currentListener(userId: string, tabId?: string): Promise<PhoneListener | null> {
	await connectDB();
	const row = await PhoneScanListener.findById(tabId ? tabRowId(userId, tabId) : userId).lean() as any;
	if (!row || Date.now() - new Date(row.seenAt).getTime() > LISTENER_FRESH_MS) return null;
	return { path: row.path ?? '', title: row.title ?? '', field: row.field ?? '' };
}

/**
 * Phone side: queue a scan (or a reload request) for this person's computer.
 * `tab` is the tab the phone is paired with: the scan waits for that tab only,
 * and is not sent at all when that tab is not listening.
 */
export async function pushFromPhone(userId: string, input: { kind?: unknown; code?: unknown; note?: unknown; tab?: unknown }) {
	await connectDB();
	void ensureIndexes();
	const tab = cleanTabId(input.tab);
	// A tab id that is not one must not fall back to "whichever tab listened last".
	if (!tab && clip(input.tab, 1)) return { sent: false as const, listener: null };
	const listener = await currentListener(userId, tab || undefined);
	if (!listener) return { sent: false as const, listener: null };
	const kind = input.kind === 'refresh' ? 'refresh' : input.kind === 'photo' ? 'photo' : input.kind === 'pair' ? 'pair' : 'code';
	if (kind === 'pair' && !tab) return { sent: false as const, listener: null };
	const code = clip(input.code, MAX_CODE);
	if (kind === 'code' && !code) return { sent: false as const, listener };
	await PhoneScanEvent.create({
		_id: generateId(), userId, kind,
		code: kind === 'refresh' || kind === 'pair' ? undefined : code,
		note: clip(input.note, 200) || undefined,
		forTab: tab || undefined
	});
	return { sent: true as const, listener };
}

/**
 * Computer side: say where this tab is listening and take the scans waiting
 * for it, oldest first. Each scan goes to one tab only: a scan from a paired
 * phone to the tab it is paired with, any other scan to the first tab that asks.
 */
export async function pollFromComputer(userId: string, tabId: string, where: { path?: unknown; title?: unknown; field?: unknown }) {
	await connectDB();
	void ensureIndexes();
	const here = { userId, tabId, path: clip(where.path, 300), title: clip(where.title, 120), field: clip(where.field, 120), seenAt: new Date() };
	await PhoneScanListener.bulkWrite([
		{ updateOne: { filter: { _id: userId }, update: { $set: here }, upsert: true } },
		{ updateOne: { filter: { _id: tabRowId(userId, tabId) }, update: { $set: here }, upsert: true } }
	], { ordered: false });
	const events: { id: string; kind: string; code: string; note: string }[] = [];
	const freshAfter = new Date(Date.now() - SCAN_FRESH_MS);
	for (let i = 0; i < 20; i++) {
		const row = await PhoneScanEvent.findOneAndUpdate(
			{ userId, claimedBy: { $exists: false }, createdAt: { $gte: freshAfter }, forTab: { $in: [null, tabId] } },
			{ $set: { claimedBy: tabId, claimedAt: new Date() } },
			{ sort: { createdAt: 1 }, new: true }
		).lean() as any;
		if (!row) break;
		events.push({ id: String(row._id), kind: row.kind ?? 'code', code: row.code ?? '', note: row.note ?? '' });
	}
	return events;
}

/** Computer side: the tab stopped listening. */
export async function stopListening(userId: string, tabId: string) {
	await connectDB();
	await PhoneScanListener.deleteMany({ $or: [{ _id: userId, tabId }, { _id: tabRowId(userId, tabId) }] });
}

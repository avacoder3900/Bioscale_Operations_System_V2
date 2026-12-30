/**
 * Phone Scanner relay (see models/phone-scan.ts). The phone and the computer
 * are tied together by the login: a scan sent from a phone reaches only a
 * computer logged in as the same person, and only one tab takes each scan.
 * The site runs on short-lived server functions, so the computer asks for new
 * scans about once a second instead of holding a connection open.
 */
import { connectDB, PhoneScanEvent, PhoneScanListener, generateId } from '$lib/server/db';

/** A listener that has not asked for this long is treated as gone. */
export const LISTENER_FRESH_MS = 6000;
/** A scan nobody took within this long is dropped instead of landing late in some other box. */
const SCAN_FRESH_MS = 20000;
const MAX_CODE = 512;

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

/** The computer that is listening for this person right now, or null. */
export async function currentListener(userId: string): Promise<PhoneListener | null> {
	await connectDB();
	const row = await PhoneScanListener.findById(userId).lean() as any;
	if (!row || Date.now() - new Date(row.seenAt).getTime() > LISTENER_FRESH_MS) return null;
	return { path: row.path ?? '', title: row.title ?? '', field: row.field ?? '' };
}

/** Phone side: queue a scan (or a reload request) for this person's computer. */
export async function pushFromPhone(userId: string, input: { kind?: unknown; code?: unknown; note?: unknown }) {
	await connectDB();
	void ensureIndexes();
	const listener = await currentListener(userId);
	if (!listener) return { sent: false as const, listener: null };
	const kind = input.kind === 'refresh' ? 'refresh' : input.kind === 'photo' ? 'photo' : 'code';
	const code = clip(input.code, MAX_CODE);
	if (kind === 'code' && !code) return { sent: false as const, listener };
	await PhoneScanEvent.create({ _id: generateId(), userId, kind, code: kind === 'refresh' ? undefined : code, note: clip(input.note, 200) || undefined });
	return { sent: true as const, listener };
}

/**
 * Computer side: say where this tab is listening and take the scans waiting
 * for it, oldest first. Each scan goes to one tab only.
 */
export async function pollFromComputer(userId: string, tabId: string, where: { path?: unknown; title?: unknown; field?: unknown }) {
	await connectDB();
	void ensureIndexes();
	await PhoneScanListener.updateOne(
		{ _id: userId },
		{ $set: { tabId, path: clip(where.path, 300), title: clip(where.title, 120), field: clip(where.field, 120), seenAt: new Date() } },
		{ upsert: true }
	);
	const events: { id: string; kind: string; code: string; note: string }[] = [];
	const freshAfter = new Date(Date.now() - SCAN_FRESH_MS);
	for (let i = 0; i < 20; i++) {
		const row = await PhoneScanEvent.findOneAndUpdate(
			{ userId, claimedBy: { $exists: false }, createdAt: { $gte: freshAfter } },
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
	await PhoneScanListener.deleteOne({ _id: userId, tabId });
}

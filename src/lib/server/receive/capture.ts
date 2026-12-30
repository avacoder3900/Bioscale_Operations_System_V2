/**
 * Hub PRD 20: phone photos into ROG receiving sessions (PR #171).
 *
 * Two steps. Each photo is checked, cleaned and stored on its own request. Then
 * one save puts the stored photos on a purchase order of the session: an
 * existing PO, a PO typed by hand, or a PO the paperwork reader builds from the
 * PO and packing-slip photos. Everything is written through the ROG service, so
 * its rules (open session, test collections, audit in live mode) hold here too.
 *
 * Storage, the reader and the ROG service arrive as `deps` so this file has no
 * database or network of its own. The real ones are in ./deps.ts.
 */
import sharp from 'sharp';
import { RogError } from '$lib/server/services/rog-error';
import {
	MAX_PHOTOS, MAX_UPLOAD_BYTES, READABLE_KINDS, isPhotoKind, isPhonePhotoKey, phonePhotoKey, sniffImageType,
	type PhotoKind
} from '$lib/receive/photo';

/** Long edge of the stored copy: what the paperwork reader is sent. */
const STORED_EDGE_PX = 2576;

export interface CaptureUser { _id: string; username: string }

export interface CaptureFile { data: Buffer; mediaType: string; fileName: string }

export interface CaptureDocument { kind: PhotoKind; r2Key: string; fileUrl: string; fileName: string }

export interface CaptureReading { poNumber: string | null; supplierName: string | null; lines: unknown[]; unreadable: string | null }

export interface CaptureDeps {
	test: boolean;
	/** Null when there is no such session. */
	sessionStatus(sessionId: string): Promise<{ status: string; sessionNumber: string } | null>;
	upload(data: Buffer, key: string, contentType: string): Promise<unknown>;
	download(key: string): Promise<Buffer>;
	/** Read the paperwork. Rejects with a RogError the operator can act on. */
	read(files: CaptureFile[]): Promise<{ extracted: CaptureReading; rotated: number; files: CaptureFile[] }>;
	readModel: string;
	addPurchaseOrder(sessionId: string, input: { poNumber: string; supplierName: string }, user: CaptureUser): Promise<{ _id: string; existing: boolean }>;
	createPoFromExtraction(sessionId: string, extracted: CaptureReading, user: CaptureUser,
		read: { durationMs: number; model: string; pages: number; rotated?: number }):
		Promise<{ poId: string; poNumber: string; existing: boolean; lines: number; flagged: number; guessed: number; leftOff: number; unreadable: string }>;
	/** The PO, only when it is in this session. */
	poInSession(sessionId: string, poId: string): Promise<{ poNumber: string; documentKeys: string[] } | null>;
	addDocument(sessionId: string, poId: string, doc: CaptureDocument, user: CaptureUser): Promise<void>;
}

async function requireOpen(deps: CaptureDeps, sessionId: string) {
	const session = sessionId ? await deps.sessionStatus(sessionId) : null;
	if (!session) throw new RogError('Session not found');
	if (session.status !== 'open') throw new RogError(`Session ${session.sessionNumber} is ${session.status}`);
	return session;
}

/**
 * Upright, sized, JPEG. sharp writes no metadata unless asked to, so the stored
 * copy carries no location or camera data (PRD 20 R9).
 */
export async function cleanPhoto(data: Buffer): Promise<{ data: Buffer; width: number; height: number }> {
	if (!sniffImageType(data)) throw new RogError('Only JPEG, PNG or WebP photos are accepted');
	try {
		const out = await sharp(data).rotate()
			.resize({ width: STORED_EDGE_PX, height: STORED_EDGE_PX, fit: 'inside', withoutEnlargement: true })
			.jpeg({ quality: 88 }).toBuffer({ resolveWithObject: true });
		return { data: out.data, width: out.info.width, height: out.info.height };
	} catch {
		throw new RogError('This photo could not be opened. Take it again.');
	}
}

export interface StoredPhoto { key: string; fileUrl: string; fileName: string; width: number; height: number; bytes: number }

/** Step one: check one photo by its bytes, clean it and store it under the session. */
export async function storePhonePhoto(deps: CaptureDeps, sessionId: string, data: Buffer,
	now: () => number = Date.now, random: () => string = () => Math.random().toString(36).slice(2, 8)): Promise<StoredPhoto> {
	if (data.length === 0) throw new RogError('The photo is empty');
	if (data.length > MAX_UPLOAD_BYTES) throw new RogError('The photo is too large');
	await requireOpen(deps, sessionId);
	const clean = await cleanPhoto(data);
	const key = phonePhotoKey(deps.test, sessionId, now(), random() || '0');
	await deps.upload(clean.data, key, 'image/jpeg');
	return {
		key, fileUrl: `/api/r2/files/${key}`, fileName: key.split('/').pop() ?? 'photo.jpg',
		width: clean.width, height: clean.height, bytes: clean.data.length
	};
}

export type CaptureTarget =
	| { mode: 'read' }
	| { mode: 'po'; poId: string }
	| { mode: 'new'; poNumber: string; supplierName: string };

export interface CaptureInput {
	sessionId: string;
	photos: { key: string; kind: PhotoKind }[];
	target: CaptureTarget;
}

export interface CaptureResult {
	poId: string;
	poNumber: string;
	attached: number;
	message: string;
}

/** Anything a browser can send, narrowed to a capture or refused. */
export function parseCapture(test: boolean, sessionId: unknown, photosJson: unknown, target: { mode?: unknown; poId?: unknown; poNumber?: unknown; supplierName?: unknown }): CaptureInput {
	const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
	if (!sid) throw new RogError('Choose a session');
	let raw: unknown;
	try {
		raw = typeof photosJson === 'string' ? JSON.parse(photosJson) : photosJson;
	} catch {
		raw = null;
	}
	if (!Array.isArray(raw) || raw.length === 0) throw new RogError('Take at least one photo');
	if (raw.length > MAX_PHOTOS) throw new RogError(`At most ${MAX_PHOTOS} photos at a time`);
	const seen = new Set<string>();
	const photos = raw.map((p: any) => {
		const key = p?.key;
		if (!isPhonePhotoKey(key, test, sid) || seen.has(key)) throw new RogError('A photo does not belong to this session. Take it again.');
		if (!isPhotoKind(p?.kind)) throw new RogError('Unknown photo type');
		seen.add(key);
		return { key, kind: p.kind as PhotoKind };
	});
	const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
	const mode = text(target.mode);
	if (mode === 'read') return { sessionId: sid, photos, target: { mode } };
	if (mode === 'po') {
		if (!text(target.poId)) throw new RogError('Choose a PO');
		return { sessionId: sid, photos, target: { mode, poId: text(target.poId) } };
	}
	if (mode === 'new') {
		if (!text(target.poNumber)) throw new RogError('PO number is required');
		if (!text(target.supplierName)) throw new RogError('Supplier is required');
		return { sessionId: sid, photos, target: { mode, poNumber: text(target.poNumber).slice(0, 80), supplierName: text(target.supplierName).slice(0, 120) } };
	}
	throw new RogError('Choose where the photos go');
}

/** Step two: put the stored photos on a PO of the session. Safe to ask twice: a photo already on the PO is skipped. */
export async function savePhoneCapture(deps: CaptureDeps, input: CaptureInput, user: CaptureUser, now: () => number = Date.now): Promise<CaptureResult> {
	await requireOpen(deps, input.sessionId);
	const notes: string[] = [];
	let poId: string;

	if (input.target.mode === 'read') {
		const pages = input.photos.filter((p) => READABLE_KINDS.includes(p.kind));
		if (pages.length === 0) throw new RogError('Mark at least one photo as PO or Packing Slip, or enter the PO number');
		const files: CaptureFile[] = [];
		for (const page of pages) {
			let data: Buffer;
			try {
				data = await deps.download(page.key);
			} catch (err) {
				console.error('[receive] stored photo could not be fetched:', err);
				throw new RogError('A saved photo could not be fetched for reading. Try again, or enter the PO number.');
			}
			files.push({ data, mediaType: 'image/jpeg', fileName: page.key.split('/').pop() ?? 'photo.jpg' });
		}
		const started = now();
		const reading = await deps.read(files);
		const durationMs = now() - started;
		const made = await deps.createPoFromExtraction(input.sessionId, reading.extracted, user,
			{ durationMs, model: deps.readModel, pages: pages.length, rotated: reading.rotated });
		poId = made.poId;
		// A photo that had to be turned is kept the way it was read, as the desktop does.
		if (reading.rotated) {
			try {
				for (let i = 0; i < pages.length; i++) await deps.upload(reading.files[i].data, pages[i].key, 'image/jpeg');
				notes.push('Photo Turned Upright');
			} catch (err) {
				console.error('[receive] upright copy not stored:', err);
			}
		}
		notes.unshift(`PO ${made.poNumber} ${made.existing ? 'Rejoined' : 'Read'}, ${made.lines} Lines`);
		if (made.flagged) notes.push(`${made.flagged} Flagged To Check`);
		if (made.guessed) notes.push(`⚠ ${made.guessed} Best Guess Parts To Double Check`);
		if (made.leftOff) notes.push(`⚠ ${made.leftOff} Printed Lines Could Not Be Read And Are Not On The PO`);
		if (made.unreadable) notes.push(`Check: ${made.unreadable}`);
	} else if (input.target.mode === 'new') {
		const made = await deps.addPurchaseOrder(input.sessionId, { poNumber: input.target.poNumber, supplierName: input.target.supplierName }, user);
		poId = made._id;
		notes.push(`PO ${input.target.poNumber} ${made.existing ? 'Rejoined' : 'Added'}`);
	} else {
		poId = input.target.poId;
	}

	const po = await deps.poInSession(input.sessionId, poId);
	if (!po) throw new RogError('Purchase order is not in this session');
	if (input.target.mode === 'po') notes.push(`PO ${po.poNumber}`);

	const have = new Set(po.documentKeys);
	let attached = 0;
	for (const photo of input.photos) {
		if (have.has(photo.key)) continue;
		await deps.addDocument(input.sessionId, poId, {
			kind: photo.kind, r2Key: photo.key, fileUrl: `/api/r2/files/${photo.key}`, fileName: `${photo.kind}-${photo.key.split('/').pop()}`
		}, user);
		have.add(photo.key);
		attached++;
	}
	notes.push(`${attached} ${attached === 1 ? 'Photo' : 'Photos'} Saved`);
	return { poId, poNumber: po.poNumber, attached, message: notes.join(' · ') };
}

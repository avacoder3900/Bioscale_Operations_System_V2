/**
 * Hub PRD 20: photos of delivery paperwork taken on the phone (/app/receive).
 * The rules both the browser and the server use. No imports, so it runs anywhere.
 *
 * The photos land on a purchase order of a ROG receiving session (PR #171), so
 * the kinds are that record's document kinds, not a list of their own.
 */

export const PHOTO_KINDS = ['po', 'packing_slip', 'coc', 'other'] as const;
export type PhotoKind = (typeof PHOTO_KINDS)[number];

export const PHOTO_KIND_LABELS: Record<PhotoKind, string> = {
	po: 'PO',
	packing_slip: 'Packing Slip',
	coc: 'Certificate',
	other: 'Other'
};

/** The kinds the paperwork reader is given. */
export const READABLE_KINDS: readonly PhotoKind[] = ['po', 'packing_slip'];

/** Photos in one capture. */
export const MAX_PHOTOS = 12;
/** Long side after the browser has downsized a photo. */
export const MAX_EDGE_PX = 2000;
export const JPEG_QUALITY = 0.85;
/** One photo per request; the server refuses a request body over 4.5 MB. */
export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;

export function isPhotoKind(value: unknown): value is PhotoKind {
	return typeof value === 'string' && (PHOTO_KINDS as readonly string[]).includes(value);
}

/** The size a photo is drawn at so its long side is at most `maxEdge`. Never enlarges. */
export function fitWithin(width: number, height: number, maxEdge = MAX_EDGE_PX): { width: number; height: number } {
	const w = Math.max(1, Math.round(width));
	const h = Math.max(1, Math.round(height));
	const long = Math.max(w, h);
	if (long <= maxEdge) return { width: w, height: h };
	const scale = maxEdge / long;
	return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
}

export type ImageType = 'jpeg' | 'png' | 'webp';

/** What the bytes are, whatever the file name or the declared type says. */
export function sniffImageType(bytes: Uint8Array): ImageType | null {
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
	const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
	if (bytes.length >= 8 && png.every((b, i) => bytes[i] === b)) return 'png';
	const ascii = (from: number, text: string) => bytes.length >= from + text.length
		&& [...text].every((c, i) => bytes[from + i] === c.charCodeAt(0));
	if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) return 'webp';
	return null;
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Folder a session's phone photos are stored under. Test sessions keep their own prefix, as in ROG. */
export function phonePhotoPrefix(test: boolean, sessionId: string): string {
	if (!ID.test(sessionId)) throw new Error('Bad session id');
	return `${test ? 'rog-test' : 'rog'}/session/${sessionId}/phone/`;
}

export function phonePhotoKey(test: boolean, sessionId: string, stamp: number, random: string): string {
	return `${phonePhotoPrefix(test, sessionId)}${stamp}-${random}.jpg`;
}

/** True only for a key this screen issued for this session: nothing else can be attached through it. */
export function isPhonePhotoKey(key: unknown, test: boolean, sessionId: string): key is string {
	if (typeof key !== 'string' || !ID.test(sessionId)) return false;
	const prefix = phonePhotoPrefix(test, sessionId);
	return key.startsWith(prefix) && /^[0-9]{1,16}-[a-z0-9]{1,16}\.jpg$/.test(key.slice(prefix.length));
}

/**
 * Chunked recording upload for the agent API (/api/agent/validation/sonic/upload).
 *
 * Vercel drops request bodies over 4.5 MB, and a lossless 5-minute recording is
 * ~30 MB. The recording laptop therefore sends the file in parts of at most
 * PART_MAX_BYTES; each part is parked in the `sonic_upload_parts` collection
 * (one document per part, well under Mongo's 16 MB limit). `finish` joins the
 * parts, checks the size and SHA-256 the laptop computed, then stores and
 * records the file exactly like the upload page (recording-store.ts) and
 * analyzes it. Parts are deleted once the file is stored; parts of abandoned
 * uploads are swept after PART_TTL_MS.
 *
 * This does not depend on the direct-to-Worker path (SONIC_DIRECT_UPLOAD).
 */
import { createHash } from 'node:crypto';
import { mongoose } from '$lib/server/db';
import { DIRECT_MAX_BYTES } from '$lib/server/sonic-direct';
import { sniffFormat } from './decode';

export const PART_MAX_BYTES = 4 * 1024 * 1024;
export const UPLOAD_MAX_BYTES = DIRECT_MAX_BYTES;
export const MAX_PARTS = Math.ceil(UPLOAD_MAX_BYTES / PART_MAX_BYTES);
const PART_TTL_MS = 24 * 60 * 60 * 1000;
const PARTS = 'sonic_upload_parts';

const UPLOAD_ID = /^[A-Za-z0-9_-]{8,64}$/;

export function validUploadId(id: string | null | undefined): id is string {
	return !!id && UPLOAD_ID.test(id);
}

function parts() {
	const db = mongoose.connection.db;
	if (!db) throw new Error('database not connected');
	return db.collection<{ _id: string; uploadId: string; part: number; data: unknown; size: number; at: Date }>(PARTS);
}

/** A stored part's bytes: the driver hands back a BSON Binary (or a Buffer). */
export function partBytes(data: unknown): Uint8Array {
	if (data instanceof Uint8Array) return data;
	const v = (data as { value?: () => Uint8Array } | null)?.value;
	if (typeof v === 'function') return v.call(data);
	throw new Error('stored part is not binary data');
}

/** Store (or replace, on a retry) one part. */
export async function putPart(uploadId: string, part: number, bytes: Uint8Array): Promise<void> {
	const data = Buffer.from(bytes);
	await parts().replaceOne(
		{ _id: `${uploadId}:${part}` },
		{ uploadId, part, data, size: data.byteLength, at: new Date() },
		{ upsert: true }
	);
}

export class UploadError extends Error {
	constructor(public status: number, message: string) {
		super(message);
	}
}

/**
 * Join parts 0..count-1 and check them against the laptop's size + SHA-256.
 * Throws UploadError (400) when a part is missing or the bytes do not match.
 */
export async function joinParts(uploadId: string, count: number, size: number, sha256: string): Promise<Uint8Array> {
	const docs = await parts().find({ uploadId }).sort({ part: 1 }).toArray();
	const have = new Set(docs.map((d) => d.part));
	const missing = Array.from({ length: count }, (_, i) => i).filter((i) => !have.has(i));
	if (missing.length) throw new UploadError(400, `missing part(s) ${missing.join(', ')} of ${count}`);
	const bufs = docs.filter((d) => d.part < count).map((d) => partBytes(d.data));
	const joined = Buffer.concat(bufs);
	if (joined.byteLength !== size) throw new UploadError(400, `size mismatch: parts hold ${joined.byteLength} bytes, expected ${size}`);
	const hash = createHash('sha256').update(joined).digest('hex');
	if (hash !== sha256.toLowerCase()) throw new UploadError(400, 'checksum mismatch: the parts do not match the file the laptop sent');
	if (!sniffFormat(joined, '')) throw new UploadError(400, 'not an analyzable recording (send WAV or M4A)');
	return new Uint8Array(joined.buffer, joined.byteOffset, joined.byteLength);
}

/** Delete this upload's parts, and any part older than PART_TTL_MS. Never throws. */
export async function dropParts(uploadId: string): Promise<void> {
	try {
		await parts().deleteMany({ $or: [{ uploadId }, { at: { $lt: new Date(Date.now() - PART_TTL_MS) } }] });
	} catch (err) {
		console.warn(`[sonic] could not delete upload parts: ${err instanceof Error ? err.message : String(err)}`);
	}
}

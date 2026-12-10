/**
 * GridFS helpers for sonic data kept in MongoDB: the analysis spectrograms
 * (bucket `sonic_spectrograms`, small).
 *
 * Recordings themselves are no longer copied here (2026-12-10): R2 is the only cloud
 * copy and the recording laptop keeps the originals. The old `sonic_recordings` bucket
 * still holds the October 2026 phone recordings; nothing reads or writes it any more.
 */
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { mongoose } from '$lib/server/db';

function bucket(name: string) {
	const db = mongoose.connection.db;
	if (!db) throw new Error('database not connected');
	return new mongoose.mongo.GridFSBucket(db, { bucketName: name });
}

export function sha256(bytes: Uint8Array): string {
	return createHash('sha256').update(bytes).digest('hex');
}

/** Write bytes into a GridFS bucket and return the new file's id. */
export async function putGridFile(
	bucketName: string,
	fileName: string,
	bytes: Uint8Array,
	metadata: Record<string, unknown>,
	contentType?: string
): Promise<string> {
	const b = bucket(bucketName);
	const upload = b.openUploadStream(fileName, { metadata: { ...metadata, ...(contentType ? { contentType } : {}) } });
	await new Promise<void>((resolve, reject) => {
		Readable.from([Buffer.from(bytes)])
			.pipe(upload)
			.on('finish', () => resolve())
			.on('error', reject);
	});
	return String(upload.id);
}

/** Read a whole GridFS file into memory (recordings are a few MB; spectrograms well under that). */
export async function readGridFile(bucketName: string, fileId: string): Promise<Uint8Array> {
	const b = bucket(bucketName);
	const chunks: Buffer[] = [];
	await new Promise<void>((resolve, reject) => {
		b.openDownloadStream(new mongoose.Types.ObjectId(fileId))
			.on('data', (c: Buffer) => chunks.push(c))
			.on('end', () => resolve())
			.on('error', reject);
	});
	return new Uint8Array(Buffer.concat(chunks));
}

/**
 * Storage + session record for a sonic recording, shared by the upload page
 * (/validation/sonic) and the agent upload endpoint (/api/agent/validation/sonic/upload).
 * Moved here unchanged from the page so both paths store and record identically.
 */
import { env } from '$env/dynamic/private';
import { ValidationSession, AuditLog, generateId } from '$lib/server/db';
import { uploadFile, getSignedDownloadUrl } from '$lib/server/r2';
import { uploadViaWorker, getR2Url } from '$lib/server/services/r2';
import { appendSpuJournal } from '$lib/server/spu-journal';
import type { SonicAssay } from './analyze';
import { microphoneStamp } from './microphone';

export type Who = { _id: string; username: string };

export function mbOf(n: number): string {
	return (n / 1048576).toFixed(1);
}

export function recordingKey(spuUdi: string, fileName: string, now: Date): string {
	const safe = fileName.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80);
	return `sonic/${spuUdi}/${now.toISOString().replace(/[:.]/g, '-')}-${safe}`;
}

/**
 * Storage path for the proxied upload. The CV capture flow already stores photos in
 * production through the Cloudflare Worker (R2_WORKER_URL + X-Upload-Secret), whose
 * native R2 binding needs no S3 credentials. The S3 credentials in the Vercel env are
 * wrong (2026-09-25: R2 rejects the access key — "length 24, should be 32") and nobody
 * can edit them right now, so the recording goes through the Worker first and falls
 * back to the S3 client only when the Worker is not configured or refuses. Downloads
 * follow the same rule: the Worker's /file/ URL when it exists, otherwise a presigned
 * S3 URL.
 */
export async function storeRecording(key: string, bytes: ArrayBuffer, contentType: string): Promise<{ key: string; size: number }> {
	let workerError: string | null = null;
	if (env.R2_WORKER_URL) {
		try {
			await uploadViaWorker(Buffer.from(bytes), key, contentType);
			return { key, size: bytes.byteLength };
		} catch (err) {
			workerError = err instanceof Error ? err.message : String(err);
			console.warn(`[sonic] worker upload failed, falling back to S3: ${workerError}`);
		}
	}
	try {
		return await uploadFile(key, bytes, contentType);
	} catch (err) {
		const s3Error = err instanceof Error ? err.message : String(err);
		throw new Error(workerError ? `worker: ${workerError}; S3: ${s3Error}` : s3Error);
	}
}

export async function recordingUrl(key: string): Promise<string> {
	if (env.R2_WORKER_URL) return getR2Url(key);
	return getSignedDownloadUrl(key, 3600);
}

export interface StoredRecording {
	spuId: string;
	spuUdi: string;
	key: string;
	fileName: string;
	size: number;
	mimeType: string;
	notes: string;
	via: 'proxy' | 'direct' | 'agent' | 'parts';
	assay: SonicAssay;
}

/** Session + audit + journal for a recording that is confirmed to be in storage. */
export async function persistRecording(r: StoredRecording, who: Who, now: Date) {
	const sessionId = generateId();
	// Every Sonic recording is made with the default microphone (2026-12-15: the iMM-6C).
	const microphone = await microphoneStamp();
	await ValidationSession.create({
		_id: sessionId,
		type: 'sonic',
		spuId: r.spuId,
		spuUdi: r.spuUdi,
		status: 'completed',
		startedAt: now,
		completedAt: now,
		userId: who._id,
		results: [
			{
				_id: generateId(),
				testType: 'sonic',
				rawData: { r2Key: r.key, fileName: r.fileName, size: r.size, mimeType: r.mimeType || null, notes: r.notes || null, via: r.via, assay: r.assay, microphone },
				processedData: null,
				passed: null,
				notes: r.notes || undefined,
				createdAt: now
			}
		]
	});
	await AuditLog.create({
		_id: generateId(),
		tableName: 'validation_sessions',
		recordId: sessionId,
		action: 'sonic_recording_upload',
		newData: { spuId: r.spuId, spuUdi: r.spuUdi, r2Key: r.key, fileName: r.fileName, size: r.size, notes: r.notes || null, via: r.via, assay: r.assay, microphone },
		changedBy: who.username,
		changedAt: now
	});
	await appendSpuJournal(
		r.spuId,
		`Sonic fingerprint recorded — ${r.fileName} (${mbOf(r.size)} MB)${r.notes ? `\n${r.notes}` : ''}`,
		who,
		{ source: 'validation', refKind: 'validation_session', refId: sessionId, refLabel: 'Sonic fingerprint' }
	);
	return { uploaded: true as const, sessionId, spuUdi: r.spuUdi, fileName: r.fileName, size: r.size };
}

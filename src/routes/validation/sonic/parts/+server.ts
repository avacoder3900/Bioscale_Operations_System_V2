import { json } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { connectDB, Spu, AuditLog, generateId } from '$lib/server/db';
import { analyzeSession } from '$lib/server/sonic/analyze';
import { dropParts, joinParts, MAX_PARTS, PART_MAX_BYTES, putPart, UPLOAD_MAX_BYTES, UploadError, validUploadId } from '$lib/server/sonic/agent-upload';
import { persistRecording, recordingKey, storeRecording, type Who } from '$lib/server/sonic/recording-store';
import type { RequestHandler } from './$types';

/**
 * Recording upload from the Sonic page in 4 MB parts, for files over Vercel's 4.5 MB body
 * cap (lossless WAVs are ~27 MB). Same parts store and checks as the recording laptop's
 * agent upload; the joined file goes to R2 through the Worker's /upload route, so it does
 * not need the Worker's /direct route (not deployed, 2026-12-10).
 *
 *   PUT  ?uploadId=<id>&part=<n>   raw bytes, ≤ 4 MB                  → { ok, part, size }
 *   POST { uploadId, parts, size, sha256, spuId, fileName, mimeType?, notes? }
 *        joins + checks, stores in R2, records the session, analyzes  → { sessionId, spuUdi, fileName, size, analyzed, analysisError }
 */
export const PUT: RequestHandler = async ({ request, url, locals }) => {
	requirePermission(locals.user, 'spu:write');
	const uploadId = url.searchParams.get('uploadId');
	const part = Number(url.searchParams.get('part'));
	if (!validUploadId(uploadId)) return json({ error: 'uploadId must be 8–64 letters, digits, _ or -' }, { status: 400 });
	if (!Number.isInteger(part) || part < 0 || part >= MAX_PARTS) return json({ error: `part must be 0–${MAX_PARTS - 1}` }, { status: 400 });
	const bytes = new Uint8Array(await request.arrayBuffer());
	if (!bytes.byteLength) return json({ error: 'empty part' }, { status: 400 });
	if (bytes.byteLength > PART_MAX_BYTES) return json({ error: `part is over ${PART_MAX_BYTES} bytes` }, { status: 413 });
	await connectDB();
	await putPart(uploadId, part, bytes);
	return json({ ok: true, part, size: bytes.byteLength });
};

export const POST: RequestHandler = async ({ request, locals }) => {
	requirePermission(locals.user, 'spu:write');
	await connectDB();
	const who: Who = { _id: locals.user!._id, username: locals.user!.username };
	const b = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	const uploadId = typeof b?.uploadId === 'string' ? b.uploadId : null;
	const count = Number(b?.parts);
	const size = Number(b?.size);
	const sha256 = typeof b?.sha256 === 'string' ? b.sha256 : '';
	const spuId = typeof b?.spuId === 'string' ? b.spuId : '';
	const fileName = typeof b?.fileName === 'string' ? b.fileName.trim().slice(0, 120) : '';
	const notes = typeof b?.notes === 'string' ? b.notes.trim().slice(0, 1000) : '';
	const sentType = typeof b?.mimeType === 'string' ? b.mimeType : '';
	if (!validUploadId(uploadId)) return json({ error: 'uploadId is required' }, { status: 400 });
	if (!Number.isInteger(count) || count < 1 || count > MAX_PARTS) return json({ error: `parts must be 1–${MAX_PARTS}` }, { status: 400 });
	if (!Number.isInteger(size) || size < 1 || size > UPLOAD_MAX_BYTES) return json({ error: `size must be 1–${UPLOAD_MAX_BYTES} bytes` }, { status: 400 });
	if (!/^[0-9a-fA-F]{64}$/.test(sha256)) return json({ error: 'sha256 (64 hex characters) is required' }, { status: 400 });
	if (!spuId) return json({ error: 'Pick the unit the recording is of' }, { status: 400 });
	if (!fileName) return json({ error: 'fileName is required' }, { status: 400 });
	const spu = (await Spu.findById(spuId).select('udi').lean()) as { _id: string; udi: string } | null;
	if (!spu) return json({ error: 'SPU not found' }, { status: 404 });

	const failed = async (status: number, error: string) => {
		try {
			await AuditLog.create({
				_id: generateId(),
				tableName: 'validation_sessions',
				recordId: null,
				action: 'sonic_recording_upload_failed',
				newData: { stage: 'parts', reason: error, spuUdi: spu.udi, fileName, size, uploadId },
				reason: error,
				changedBy: who.username,
				changedAt: new Date()
			});
		} catch {
			/* never mask the real error */
		}
		return json({ error }, { status });
	};

	let bytes: Uint8Array;
	try {
		bytes = await joinParts(uploadId, count, size, sha256);
	} catch (err) {
		if (err instanceof UploadError) return failed(err.status, err.message);
		return failed(500, `could not read the parts: ${err instanceof Error ? err.message : String(err)}`);
	}

	const now = new Date();
	const key = recordingKey(spu.udi, fileName, now);
	const mimeType = sentType || (fileName.toLowerCase().endsWith('.wav') ? 'audio/wav' : 'audio/mp4');
	try {
		await storeRecording(key, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, mimeType);
	} catch (err) {
		return failed(502, `Upload to storage failed: ${err instanceof Error ? err.message : String(err)}`);
	}
	const saved = await persistRecording(
		{ spuId: spu._id, spuUdi: spu.udi, key, fileName, size: bytes.byteLength, mimeType, notes, via: 'parts', assay: 'SONIC' },
		who,
		now
	);
	await dropParts(uploadId);
	let analysis: { ok: boolean; error: string | null };
	try {
		analysis = await analyzeSession(saved.sessionId, who, bytes);
	} catch (err) {
		analysis = { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
	return json({ sessionId: saved.sessionId, spuUdi: spu.udi, fileName, size: bytes.byteLength, analyzed: analysis.ok, analysisError: analysis.error });
};

/** Join + store in R2 + analysis of a ~30 MB recording. */
export const config = { maxDuration: 60 };

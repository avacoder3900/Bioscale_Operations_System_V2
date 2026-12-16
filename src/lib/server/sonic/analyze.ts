/**
 * Server-side sonic analysis (VALIDATION-08). The stored recording is the
 * record; everything here is derived from it and can be recomputed:
 *   analyzeSession  — R2 → decode → fingerprint → results.0.processedData
 * The reference set and its verdict were removed 2026-12-15: the analysis is data
 * (and Claude's, when someone asks), never a pass/fail.
 * Never touches Spu.validation.* or the release gate.
 */
import { env } from '$env/dynamic/private';
import { AssayDefinition, ValidationSession, AuditLog, generateId } from '$lib/server/db';
import { getSignedDownloadUrl } from '$lib/server/r2';
import { getR2Url } from '$lib/server/services/r2';
import { fetchRecording } from './fetch';
export { fetchRecording };
import { ANALYSIS_VERSION, SR } from './constants';
import { decodeRecording, NotAnalyzableError } from './decode';
import { fingerprint, type Fingerprint } from './features';
import { putGridFile } from './archive';
import { computeSpectrogram, encodeSpectrogram, spectroTopHz, SPECTRO_VERSION } from './spectrogram';
import { applyCalibration } from './calibration';
import { detectBeeps } from './beeps';
import { microphoneForSession } from './microphone';
import { analyzeMotion } from './motion';
import { buildTimeline, SONIC_ASSAY_ID } from './timeline';

let bcodeCache: { at: number; code: any[] } | null = null;

/** The SONIC assay's BCODE.code (cached 10 min): the steps the motion analysis matches. */
async function sonicCode(): Promise<any[]> {
	if (bcodeCache && Date.now() - bcodeCache.at < 600_000) return bcodeCache.code;
	const a = (await AssayDefinition.findById(SONIC_ASSAY_ID).select('BCODE').lean()) as any;
	const code = a?.BCODE?.code;
	if (!Array.isArray(code) || !code.length) throw new Error(`Assay ${SONIC_ASSAY_ID} has no BCODE steps`);
	bcodeCache = { at: Date.now(), code };
	return code;
}

/** GridFS bucket for the fine spectrograms (derived data — recomputable from the recording). */
export const SPECTRO_BUCKET = 'sonic_spectrograms';

/** Only the SONIC test is recorded (2026-12-15). Older BCODE / OTHER recordings keep their stored value. */
export type SonicAssay = 'SONIC';

export interface Who {
	_id: string;
	username: string;
}

/** Playable URL: the Worker's /file/ route when configured, else a presigned S3 URL. */
export async function recordingUrl(key: string): Promise<string | null> {
	try {
		if (env.R2_WORKER_URL) return getR2Url(key);
		return await getSignedDownloadUrl(key, 3600);
	} catch {
		return null;
	}
}

function pd(session: any): Record<string, any> {
	return (session?.results?.[0]?.processedData ?? null) || {};
}

async function audit(action: string, sessionId: string, who: Who, newData: Record<string, unknown>, oldData?: unknown) {
	await AuditLog.create({
		_id: generateId(),
		tableName: 'validation_sessions',
		recordId: sessionId,
		action,
		oldData: oldData ?? null,
		newData,
		changedBy: who.username,
		changedAt: new Date()
	});
}

/**
 * Set keys inside results.<resultId>.processedData without rewriting the rest of it,
 * so an analyze that takes a few seconds cannot wipe a reference mark or verdict written
 * meanwhile (a whole-object $set built from a stale read did exactly that). processedData
 * starts as null from the upload and Mongo cannot $set a sub-path under null, so it is
 * first turned into {} — only while it is still null/missing.
 */
export async function writeProcessed(sessionId: string, resultId: string, patch: Record<string, unknown>, extra: Record<string, unknown> = {}) {
	await ValidationSession.updateOne(
		{ _id: sessionId, results: { $elemMatch: { _id: resultId, processedData: null } } },
		{ $set: { 'results.$.processedData': {} } }
	);
	const set: Record<string, unknown> = { ...extra };
	for (const [k, v] of Object.entries(patch)) set[`results.$.processedData.${k}`] = v;
	const r = await ValidationSession.updateOne({ _id: sessionId, 'results._id': resultId }, { $set: set });
	if (r.matchedCount === 0) throw new Error('Sonic recording not found');
}

/**
 * `bytes`: the recording just uploaded, when the caller has it (saves reading it back from R2).
 * The motion analysis (steps, recording check, hold hum) runs inside every analysis.
 * `opts` is kept for older callers and ignored.
 */
export async function analyzeSession(sessionId: string, who: Who, bytes?: Uint8Array, opts: { window?: boolean; journal?: boolean } = {}) {
	const s = (await ValidationSession.findById(sessionId).lean()) as any;
	if (!s || s.type !== 'sonic') throw new Error('Sonic recording not found');
	const result = s.results?.[0];
	const raw = result?.rawData ?? {};
	if (!raw.r2Key) throw new Error('This session has no stored recording');

	const started = Date.now();
	let analysis: Record<string, unknown>;
	let fp: Fingerprint | null = null;
	let spectro: Record<string, unknown> | null = null;
	let microphone: Record<string, unknown> | null = null;
	let motion: Record<string, unknown> | null = null;
	let motionError: string | null = null;
	try {
		// R2 holds the recording (2026-12-10: no MongoDB copy any more).
		const data = bytes ?? (await fetchRecording(raw.r2Key));
		const dec = await decodeRecording(data, raw.fileName ?? '');
		// Microphone calibration (2026-12-15): the whole analysis sees the corrected sound.
		const mic = await microphoneForSession(s);
		const samples = mic && mic.curve.points.length ? applyCalibration(dec.samples, mic.curve.points, SR) : dec.samples;
		microphone = mic
			? { id: mic.id, model: `${mic.brand} ${mic.model}`, serial: mic.serial, calibrationSha256: mic.calibrationSha256, calibrated: mic.curve.points.length > 0 }
			: null;
		fp = fingerprint(samples, { lossless: dec.lossless });
		// SPU buzzer beeps (600 Hz): the start beep anchors the step placement.
		const beeps = detectBeeps(samples, SR);
		// Fine spectrogram (50 ms × 64 bands) for the SONIC window analysis, in GridFS.
		const sp = computeSpectrogram(samples, { lossless: dec.lossless });
		const fileId = await putGridFile(SPECTRO_BUCKET, `${sessionId}.spectro`, encodeSpectrogram(sp), {
			sessionId,
			version: SPECTRO_VERSION,
			frames: sp.frames,
			bands: sp.bands,
			lossless: dec.lossless
		});
		// Motion analysis (2026-12-16): steps placed from the motion itself, the recording check, hold hum.
		try {
			const code = await sonicCode();
			const plan = buildTimeline(code).steps.map((x) => ({ index: x.index, kind: x.kind, label: x.label, short: x.short }));
			motion = analyzeMotion(samples, SR, code, plan) as unknown as Record<string, unknown>;
		} catch (err) {
			motionError = err instanceof Error ? err.message : String(err);
		}
		spectro = { fileId, version: SPECTRO_VERSION, frames: sp.frames, bands: sp.bands, frameS: sp.frameS, t0: sp.t0, topHz: spectroTopHz(sp.bands) };
		analysis = {
			version: ANALYSIS_VERSION,
			analyzedAt: new Date(),
			analyzedBy: who.username,
			durationS: fp.durationS,
			sampleRate: fp.sampleRate,
			sourceRate: dec.sourceRate,
			channels: dec.channels,
			decoder: dec.decoder,
			codec: dec.codec,
			lossless: dec.lossless,
			maxHz: fp.maxHz,
			microphone,
			beeps,
			motionError,
			ms: Date.now() - started
		};
	} catch (err) {
		analysis = {
			version: ANALYSIS_VERSION,
			analyzedAt: new Date(),
			analyzedBy: who.username,
			error: err instanceof NotAnalyzableError ? err.message : `analysis failed: ${err instanceof Error ? err.message : String(err)}`
		};
	}
	// A failed RE-analysis (Worker hiccup, timeout) must not wipe a good fingerprint —
	// that would silently drop a reference unit from its reference set. Keep the last
	// good analysis and record the failed attempt beside it instead.
	const hadFingerprint = !!pd(s).fingerprint;
	if (!fp && hadFingerprint) {
		await writeProcessed(sessionId, result._id, { lastFailure: { at: analysis.analyzedAt, by: who.username, error: analysis.error } });
	} else {
		await writeProcessed(sessionId, result._id, { analysis, fingerprint: fp, spectrogram: spectro, motion, lastFailure: null });
	}
	await audit('sonic_analysis', sessionId, who, {
		keptPreviousFingerprint: !fp && hadFingerprint,
		spuUdi: s.spuUdi,
		r2Key: raw.r2Key,
		version: ANALYSIS_VERSION,
		ok: !!fp,
		error: (analysis.error as string) ?? null,
		durationS: fp?.durationS ?? null,
		lossless: fp?.lossless ?? null,
		microphone,
		events: fp?.events.length ?? null,
		stepsMatched: (motion as any)?.matched ?? null,
		problems: (motion as any)?.check?.problems ?? null,
		motionError
	});
	return { ok: !!fp, error: (analysis.error as string) ?? null, motionError };
}

export interface LoadedFingerprint {
	id: string;
	spuId: string | null;
	spuUdi: string;
	assay: string | null;
	fileName: string | null;
	at: string | null;
	reference: boolean;
	fp: Fingerprint;
}

/** Sessions with a fingerprint, as compare items. */
export async function loadFingerprints(filter: Record<string, unknown>): Promise<LoadedFingerprint[]> {
	// A recording marked unusable (SONIC workflow step 5) never takes part in a comparison.
	// `$type: 'object'`, NOT `$ne: null`: `results` is an array, so Mongo also reads the
	// `0` as a field name on each element — that reading is null, and `$ne` fails the
	// whole document. `$ne: null` matched 0 of 11 analyzed recordings (2026-10-06).
	const rows = (await ValidationSession.find({
		type: 'sonic',
		'results.0.processedData.fingerprint': { $type: 'object' },
		'results.0.rawData.review.status': { $ne: 'unusable' },
		...filter
	})
		.select('spuId spuUdi createdAt results')
		.sort({ createdAt: 1 })
		.lean()) as any[];
	return rows
		.filter((r) => r.results?.[0]?.processedData?.fingerprint)
		.map((r) => {
			const res = r.results[0];
			return {
				id: r._id,
				spuId: r.spuId ?? null,
				spuUdi: r.spuUdi ?? '?',
				assay: res.rawData?.assay ?? null,
				fileName: res.rawData?.fileName ?? null,
				at: r.createdAt ? new Date(r.createdAt).toISOString() : null,
				reference: !!res.processedData?.reference?.on,
				fp: res.processedData.fingerprint as Fingerprint
			};
		});
}

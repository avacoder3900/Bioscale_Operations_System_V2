/**
 * SONIC recording review: "unusable" (the operator's call that a recording can't be
 * used), the SONIC plan timeline, and the stored spectrogram for the review picture.
 *
 * results[0].rawData.review = {
 *   status: 'unusable', reason, by, at,
 *   history: [earlier reviews]           // a new review never loses the old one
 * }
 *
 * The recording itself is never touched. Every change is audited and "unusable"
 * is journaled on the unit. The window, step placement and anomaly check were
 * removed on 2026-12-16 (replaced by processedData.motion).
 */
import { AssayDefinition, AuditLog, ValidationSession, generateId } from '$lib/server/db';
import { appendSpuJournal } from '$lib/server/spu-journal';
import { SPECTRO_BUCKET, type Who } from './analyze';
import { readGridFile } from './archive';
import { decodeSpectrogram, type Spectrogram } from './spectrogram';
import { buildTimeline, SONIC_ASSAY_ID, type Timeline } from './timeline';

let timelineCache: { at: number; tl: Timeline } | null = null;

/** The SONIC assay's 48-step timeline, from its BCODE in assay_definitions (cached 10 min). */
export async function sonicTimeline(): Promise<Timeline> {
	if (timelineCache && Date.now() - timelineCache.at < 600_000) return timelineCache.tl;
	const a = (await AssayDefinition.findById(SONIC_ASSAY_ID).select('BCODE').lean()) as any;
	const code = a?.BCODE?.code;
	if (!Array.isArray(code) || !code.length) throw new Error(`Assay ${SONIC_ASSAY_ID} has no BCODE steps`);
	const tl = buildTimeline(code, SONIC_ASSAY_ID);
	timelineCache = { at: Date.now(), tl };
	return tl;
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

async function loadSonic(sessionId: string) {
	const s = (await ValidationSession.findById(sessionId).lean()) as any;
	if (!s || s.type !== 'sonic') throw new Error('Sonic recording not found');
	const res = s.results?.[0];
	if (!res?._id) throw new Error('This session has no recording result');
	return { s, res };
}

/** The stored fine spectrogram of a session, or null when it hasn't been built. */
export async function loadSpectrogram(processedData: any): Promise<Spectrogram | null> {
	const meta = processedData?.spectrogram;
	if (!meta?.fileId) return null;
	const bytes = await readGridFile(SPECTRO_BUCKET, meta.fileId);
	return decodeSpectrogram(bytes, { frames: meta.frames, bands: meta.bands, frameS: meta.frameS, t0: meta.t0 });
}

function pushHistory(review: any): any[] {
	if (!review) return [];
	const { history, ...rest } = review;
	return [...(Array.isArray(history) ? history : []), rest];
}

/** The recording can't be used (talking, door slam, phone moved…). */
export async function markUnusable(sessionId: string, reason: string, who: Who) {
	const { s, res } = await loadSonic(sessionId);
	const why = reason.trim();
	if (!why) throw new Error('Say why the recording is unusable');
	const before = res.rawData?.review ?? null;
	const review = { status: 'unusable', reason: why.slice(0, 500), by: who.username, at: new Date(), history: pushHistory(before) };
	await ValidationSession.updateOne({ _id: sessionId, 'results._id': res._id }, { $set: { 'results.$.rawData.review': review } });
	await audit('sonic_marked_unusable', sessionId, who, { spuUdi: s.spuUdi, reason: review.reason }, before ? { status: before.status } : null);
	if (s.spuId) {
		await appendSpuJournal(s.spuId, `Sonic recording marked unusable — re-record. Reason: ${review.reason}`, who, {
			source: 'validation',
			refKind: 'validation_session',
			refId: sessionId,
			refLabel: 'Sonic fingerprint'
		});
	}
}

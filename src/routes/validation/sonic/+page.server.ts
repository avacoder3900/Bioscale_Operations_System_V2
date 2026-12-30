import { fail } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { connectDB, Spu, ValidationSession, User, AuditLog, generateId } from '$lib/server/db';
import { mbOf, persistRecording, recordingKey, recordingUrl, storeRecording } from '$lib/server/sonic/recording-store';
import { DIRECT_MAX_BYTES, directUploadEnabled, headWorkerObject, mintDirectUploadToken } from '$lib/server/sonic-direct';
import { analyzeSession } from '$lib/server/sonic/analyze';
import { markUnusable } from '$lib/server/sonic/review';
import type { MotionAnalysis } from '$lib/sonic-motion';
import { defaultMicrophone } from '$lib/server/sonic/microphone';
import { resolveSpuToken, sonicRunState, startSonicRun } from '$lib/server/sonic/remote-run';
import type { Actions, PageServerLoad } from './$types';

/**
 * Sonic fingerprint (2026-09-15 plan). Like the thermocouple test, the device
 * is triggered by a special barcode (SONIC-, firmware v96) and runs the
 * motion-only assay; a person records the sound with a phone and drops the
 * file here against the unit. The recording is stored in R2 and the session
 * is the DHR record. Waveform analysis comes later, once we have recordings.
 *
 * Two ways in (2026-09-30):
 *   upload          — the file rides the form POST through this function. Vercel
 *                     drops function bodies over 4.5 MB before we run, so this
 *                     path is capped at PROXY_MAX_BYTES.
 *   presign+record  — when SONIC_DIRECT_UPLOAD=1 the browser PUTs the file
 *                     straight to the R2 Worker with a token from `presign`, then
 *                     `record` HEADs the object and writes the session. Up to
 *                     DIRECT_MAX_BYTES. See $lib/server/sonic-direct.
 * Every failed attempt gets an AuditLog row (sonic_recording_upload_failed) so
 * the next "it didn't log" is answerable from the database.
 *
 * Analysis (VALIDATION-08, $lib/server/sonic): after a recording is stored the
 * page calls `analyze`, which decodes it on the server, applies the microphone
 * calibration, stores a fingerprint and the motion analysis (processedData.motion,
 * 2026-12-16: no anomaly check, step placement editor or test window). Compare lives at ./compare.
 */
const AUDIO_EXT = ['wav', 'm4a', 'mp3', 'aac', 'ogg', 'webm', 'flac', 'caf', 'mp4'];
/** Vercel's serverless request-body cap. Bigger bodies never reach this file. */
const PROXY_MAX_BYTES = 4.5 * 1024 * 1024;

type Who = { _id: string; username: string };

function isAudio(fileName: string, mimeType: string): boolean {
	const ext = (fileName.split('.').pop() ?? '').toLowerCase();
	return AUDIO_EXT.includes(ext) || mimeType.startsWith('audio/');
}

function whoOf(locals: App.Locals): Who {
	return { _id: locals.user!._id, username: locals.user!.username };
}

/** A failed attempt is still evidence. Never throws — a logging failure must not mask the real one. */
async function logFailedAttempt(who: Who, stage: string, reason: string, details: Record<string, unknown>): Promise<void> {
	try {
		await AuditLog.create({
			_id: generateId(),
			tableName: 'validation_sessions',
			recordId: null,
			action: 'sonic_recording_upload_failed',
			newData: { stage, reason, ...details },
			reason,
			changedBy: who.username,
			changedAt: new Date()
		});
	} catch (err) {
		console.warn(`[sonic] could not write failure audit row: ${err instanceof Error ? err.message : String(err)}`);
	}
}

/** The list's one-line view of processedData.motion. */
function motionSummary(m: Partial<MotionAnalysis> | null | undefined): { matched: number; of: number; problems: string[] } | null {
	if (!m?.matched) return null;
	return { matched: m.matched.groups, of: m.matched.of, problems: [...(m.check?.problems ?? [])] };
}

export const load: PageServerLoad = async ({ locals }) => {
	requirePermission(locals.user, 'spu:read');
	await connectDB();

	// Only units BIMS can reach (a Particle device linked), as on Screen and Bench (2026-12-16).
	const spus = (await Spu.find({ status: { $ne: 'retired' }, 'particleLink.particleDeviceId': { $exists: true, $nin: [null, ''] } })
		.select('_id udi status')
		.sort({ udi: 1 })
		.lean()) as any[];

	// The fingerprint (~100–250 KB each) and the motion detail stay in the database; the list only needs their status.
	// This page is the SONIC test only (2026-10-05): SONIC recordings, plus older
	// ones whose assay was never set (they can be set to SONIC from the list).
	const sessions = (await ValidationSession.find({ type: 'sonic', 'results.0.rawData.assay': { $in: ['SONIC', null] } })
		.select(
			'-results.processedData.fingerprint -results.processedData.windowAnalysis -results.processedData.motion.segments -results.processedData.motion.groups -results.processedData.motion.steps -results.processedData.motion.holdHum'
		)
		.sort({ createdAt: -1 })
		// Every recording, so each unit's bubble lists all of its recordings (2026-12-16; ~145 then).
		.limit(500)
		.lean()) as any[];
	const userIds = [...new Set(sessions.map((s) => s.userId).filter(Boolean))];
	const users = userIds.length ? ((await User.find({ _id: { $in: userIds } }, { username: 1 }).lean()) as any[]) : [];
	const nameOf = new Map(users.map((u) => [u._id, u.username]));

	const recent = await Promise.all(
		sessions.map(async (s) => {
			const r = (s.results ?? [])[0]?.rawData ?? {};
			const p = (s.results ?? [])[0]?.processedData ?? {};
			const a = p?.analysis ?? null;
			let url: string | null = null;
			try {
				url = r.r2Key ? await recordingUrl(r.r2Key) : null;
			} catch {
				url = null;
			}
			return {
				id: s._id as string,
				spuUdi: (s.spuUdi ?? null) as string | null,
				spuId: (s.spuId ?? null) as string | null,
				fileName: (r.fileName ?? null) as string | null,
				size: (r.size ?? null) as number | null,
				mimeType: (r.mimeType ?? null) as string | null,
				notes: (r.notes ?? null) as string | null,
				recordedBy: nameOf.get(s.userId) ?? null,
				at: s.createdAt ? new Date(s.createdAt).toISOString() : null,
				url,
				assay: (r.assay ?? null) as string | null,
				analysis: a
					? a.error
						? { state: 'error' as const, error: String(a.error) }
						: { state: 'done' as const, durationS: (a.durationS ?? null) as number | null }
					: { state: 'pending' as const },
				// null = analyzed before codecs were recorded, or not analyzed yet.
				lossless: (a && !a.error ? (a.lossless ?? null) : null) as boolean | null,
				unusable: r.review?.status === 'unusable' ? { reason: (r.review.reason ?? null) as string | null } : null,
				// null = analyzed before the motion analysis existed (2026-12-16): Re-Analyze adds it.
				motion: motionSummary(p?.motion)
			};
		})
	);

	const directUpload = directUploadEnabled();
	return {
		spus: spus.map((s) => ({ id: s._id, udi: s.udi, status: s.status })),
		recent,
		directUpload,
		// Anything over the proxy cap goes up in 4 MB parts (validation/sonic/parts), up to 80 MB.
		maxBytes: DIRECT_MAX_BYTES,
		// Files up to this size always take the proxied path, even with direct
		// upload on — it only needs the Worker's long-standing /upload route.
		proxyMaxBytes: PROXY_MAX_BYTES,
		microphone: await (async () => {
			const m = await defaultMicrophone();
			return m ? { label: `${m.brand} ${m.model} ${m.serial}`, calibrated: m.curve.points.length > 0 } : null;
		})()
	};
};

export const actions: Actions = {
	/** The unit's device state (0 = idle), so the page only offers Start Sonic Test on an idle unit. */
	unitState: async ({ request, locals }) => {
		requirePermission(locals.user, 'spu:read');
		await connectDB();
		const spuId = (await request.formData()).get('spuId')?.toString() ?? '';
		if (!spuId) return fail(400, { error: 'Pick the unit' });
		return { state: await sonicRunState(await resolveSpuToken(spuId)) };
	},

	/** Start the SONIC test on a unit without the SONIC barcode cartridge (run_screen, see sonic/remote-run). */
	startRun: async ({ request, locals }) => {
		requirePermission(locals.user, 'spu:write');
		await connectDB();
		const spuId = (await request.formData()).get('spuId')?.toString() ?? '';
		if (!spuId) return fail(400, { error: 'Pick the unit to start' });
		const spu = await resolveSpuToken(spuId);
		const r = await startSonicRun(spu, 'started from the Sonic Fingerprint page', whoOf(locals));
		if (!r.queued) return fail(409, { error: `${r.spuUdi}: Sonic test not started, ${r.error}` });
		return { started: true, spuUdi: r.spuUdi };
	},

	/** Proxied path: the file rides the multipart POST through this function (≤ 4.5 MB). */
	upload: async ({ request, locals }) => {
		requirePermission(locals.user, 'spu:write');
		await connectDB();
		const who: Who = { _id: locals.user!._id, username: locals.user!.username };

		const form = await request.formData();
		const spuId = form.get('spuId')?.toString() ?? '';
		const notes = (form.get('notes')?.toString() ?? '').trim();
		const file = form.get('file');
		if (!spuId) return fail(400, { error: 'Pick the unit the recording is of' });
		if (!(file instanceof File) || file.size === 0) {
			await logFailedAttempt(who, 'validate', 'no file or zero bytes (iCloud-only file not downloaded?)', { spuId, fileName: file instanceof File ? file.name : null });
			return fail(400, { error: 'Choose the audio file. If it lives in iCloud, open it in the Files app first so it downloads to the phone.' });
		}
		if (file.size > PROXY_MAX_BYTES) {
			await logFailedAttempt(who, 'validate', 'over proxy size cap', { spuId, fileName: file.name, size: file.size, cap: PROXY_MAX_BYTES });
			return fail(400, { error: `That file is ${mbOf(file.size)} MB — this path takes recordings under ${mbOf(PROXY_MAX_BYTES)} MB` });
		}
		if (!isAudio(file.name, file.type)) {
			await logFailedAttempt(who, 'validate', 'not audio', { spuId, fileName: file.name, mimeType: file.type });
			return fail(400, { error: `Not an audio file (.${AUDIO_EXT.join(', .')})` });
		}

		const spu = (await Spu.findById(spuId).select('udi finalizedAt').lean()) as any;
		if (!spu) return fail(404, { error: 'SPU not found' });

		const now = new Date();
		const key = recordingKey(spu.udi, file.name, now);
		let stored: { key: string; size: number };
		const bytes = new Uint8Array(await file.arrayBuffer());
		try {
			stored = await storeRecording(key, bytes.buffer as ArrayBuffer, file.type || 'application/octet-stream');
		} catch (err) {
			const reason = err instanceof Error ? err.message : String(err);
			await logFailedAttempt(who, 'storage', reason, { spuId, spuUdi: spu.udi, key, fileName: file.name, size: file.size, mimeType: file.type });
			return fail(500, { error: `Upload to storage failed: ${reason}` });
		}

		const saved = await persistRecording(
			{ spuId, spuUdi: spu.udi, key: stored.key, fileName: file.name, size: stored.size, mimeType: file.type, notes, via: 'proxy', assay: 'SONIC' },
			who,
			now
		);
		// R2 is the only cloud copy (2026-12-10): recordings are kept on the recording laptop, not in MongoDB.
		return saved;
	},

	/** Direct path, step 1: validate and hand the browser a one-key, short-lived Worker token. */
	presign: async ({ request, locals }) => {
		requirePermission(locals.user, 'spu:write');
		await connectDB();
		const who: Who = { _id: locals.user!._id, username: locals.user!.username };
		if (!directUploadEnabled()) return fail(400, { error: 'Direct upload is not enabled on this deployment' });

		const form = await request.formData();
		const spuId = form.get('spuId')?.toString() ?? '';
		const fileName = (form.get('fileName')?.toString() ?? '').trim();
		const size = Number(form.get('size')?.toString() ?? '');
		const mimeType = form.get('mimeType')?.toString() ?? '';
		if (!spuId) return fail(400, { error: 'Pick the unit the recording is of' });
		if (!fileName || !Number.isFinite(size) || size <= 0) {
			await logFailedAttempt(who, 'validate', 'no file or zero bytes (iCloud-only file not downloaded?)', { spuId, fileName, size, via: 'direct' });
			return fail(400, { error: 'Choose the audio file. If it lives in iCloud, open it in the Files app first so it downloads to the phone.' });
		}
		if (size > DIRECT_MAX_BYTES) {
			await logFailedAttempt(who, 'validate', 'over direct size cap', { spuId, fileName, size, cap: DIRECT_MAX_BYTES, via: 'direct' });
			return fail(400, { error: `That file is ${mbOf(size)} MB — keep recordings under ${mbOf(DIRECT_MAX_BYTES)} MB` });
		}
		if (!isAudio(fileName, mimeType)) {
			await logFailedAttempt(who, 'validate', 'not audio', { spuId, fileName, mimeType, via: 'direct' });
			return fail(400, { error: `Not an audio file (.${AUDIO_EXT.join(', .')})` });
		}
		const spu = (await Spu.findById(spuId).select('udi').lean()) as any;
		if (!spu) return fail(404, { error: 'SPU not found' });

		const key = recordingKey(spu.udi, fileName, new Date());
		const grant = await mintDirectUploadToken(key, DIRECT_MAX_BYTES);
		return { presign: { ...grant, spuUdi: spu.udi as string } };
	},

	/** Direct path, step 2: the browser says the PUT succeeded; trust storage, not the browser. */
	record: async ({ request, locals }) => {
		requirePermission(locals.user, 'spu:write');
		await connectDB();
		const who: Who = { _id: locals.user!._id, username: locals.user!.username };
		if (!directUploadEnabled()) return fail(400, { error: 'Direct upload is not enabled on this deployment' });

		const form = await request.formData();
		const spuId = form.get('spuId')?.toString() ?? '';
		const key = form.get('key')?.toString() ?? '';
		const fileName = (form.get('fileName')?.toString() ?? '').trim();
		const size = Number(form.get('size')?.toString() ?? '');
		const mimeType = form.get('mimeType')?.toString() ?? '';
		const notes = (form.get('notes')?.toString() ?? '').trim();
		if (!spuId || !key || !fileName) return fail(400, { error: 'Missing upload details' });

		const spu = (await Spu.findById(spuId).select('udi').lean()) as any;
		if (!spu) return fail(404, { error: 'SPU not found' });
		if (!key.startsWith(`sonic/${spu.udi}/`)) {
			await logFailedAttempt(who, 'record', 'key does not belong to this unit', { spuId, spuUdi: spu.udi, key, via: 'direct' });
			return fail(400, { error: 'That upload does not belong to this unit' });
		}

		let head: { size: number; contentType: string } | null;
		try {
			head = await headWorkerObject(key);
		} catch (err) {
			const reason = err instanceof Error ? err.message : String(err);
			await logFailedAttempt(who, 'record', `HEAD failed: ${reason}`, { spuId, spuUdi: spu.udi, key, fileName, size, via: 'direct' });
			return fail(502, { error: `Could not confirm the file in storage: ${reason}` });
		}
		if (!head) {
			await logFailedAttempt(who, 'record', 'object not found after PUT', { spuId, spuUdi: spu.udi, key, fileName, size, via: 'direct' });
			return fail(400, { error: 'The file did not arrive in storage. Try the upload again.' });
		}
		if (Number.isFinite(size) && size > 0 && head.size !== size) {
			await logFailedAttempt(who, 'record', 'size mismatch', { spuId, spuUdi: spu.udi, key, fileName, size, storedSize: head.size, via: 'direct' });
			return fail(400, { error: `Storage has ${mbOf(head.size)} MB but the phone sent ${mbOf(size)} MB — the upload was cut short. Try again.` });
		}

		const saved = await persistRecording(
			{ spuId, spuUdi: spu.udi, key, fileName, size: head.size, mimeType: mimeType || head.contentType, notes, via: 'direct', assay: 'SONIC' },
			who,
			new Date()
		);
		return saved;
	},

	/** Decode on the server, apply the microphone calibration, store the fingerprint and the motion analysis. */
	analyze: async ({ request, locals }) => {
		requirePermission(locals.user, 'spu:write');
		await connectDB();
		const sessionId = (await request.formData()).get('sessionId')?.toString() ?? '';
		if (!sessionId) return fail(400, { error: 'Missing recording' });
		try {
			const r = await analyzeSession(sessionId, whoOf(locals));
			if (!r.ok) return fail(422, { error: `Could not analyze: ${r.error}`, analyzedId: sessionId });
			return { analyzed: true, analyzedId: sessionId };
		} catch (err) {
			return fail(500, { error: err instanceof Error ? err.message : String(err), analyzedId: sessionId });
		}
	},

	/** The recording can't be used — re-record. */
	markUnusable: async ({ request, locals }) => {
		requirePermission(locals.user, 'spu:write');
		await connectDB();
		const form = await request.formData();
		const sessionId = form.get('sessionId')?.toString() ?? '';
		const reason = form.get('reason')?.toString() ?? '';
		if (!sessionId) return fail(400, { error: 'Missing recording' });
		try {
			await markUnusable(sessionId, reason, whoOf(locals));
			return { unusable: true };
		} catch (err) {
			return fail(400, { error: err instanceof Error ? err.message : String(err) });
		}
	}
};

export const config = { maxDuration: 60 };

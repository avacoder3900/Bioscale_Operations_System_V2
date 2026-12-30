import { error } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { connectDB, ValidationSession, User } from '$lib/server/db';
import { recordingUrl } from '$lib/server/sonic/analyze';
import { FRAME_S, TICK_S } from '$lib/server/sonic/constants';
import type { Fingerprint } from '$lib/server/sonic/features';
import { MOTION_VERSION, type MotionAnalysis } from '$lib/sonic-motion';
import type { PageServerLoad } from './$types';

const SONIC_ASSAY = { $in: ['SONIC', null] };

function median(xs: number[]): number | null {
	if (!xs.length) return null;
	const s = [...xs].sort((a, b) => a - b);
	const m = Math.floor(s.length / 2);
	return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Key each hold-hum pause to the group it follows: the last matched group that ends at or
 * before the pause starts (null when no group comes before it). Same rule as SonicReview.
 */
function pauseKeys(groups: any[], hums: any[]): (number | null)[] {
	const ends = (groups ?? [])
		.filter((g) => g?.matched && typeof g.t1 === 'number')
		.map((g) => ({ id: g.id as number, t1: g.t1 as number }))
		.sort((a, b) => a.t1 - b.t1);
	return (hums ?? []).map((h) => {
		let key: number | null = null;
		for (const g of ends) {
			if (g.t1 <= h.t0 + 1e-6) key = g.id;
			else break;
		}
		return key;
	});
}

/**
 * One sonic recording: the recording check, the timeline with the motion-placed steps,
 * listening (this SPU and the same moment on others), the motion timing per step group
 * and the fingerprint charts. The motion analysis lives at results[0].processedData.motion
 * ($lib/sonic-motion); recordings analyzed before it have none until Re-Analyze.
 */
export const load: PageServerLoad = async ({ locals, params }) => {
	requirePermission(locals.user, 'spu:read');
	await connectDB();

	const s = (await ValidationSession.findById(params.sessionId).lean()) as any;
	if (!s || s.type !== 'sonic') throw error(404, 'Sonic recording not found');
	const res = s.results?.[0] ?? {};
	const raw = res.rawData ?? {};
	const p = res.processedData ?? {};
	const fp = (p.fingerprint ?? null) as Fingerprint | null;
	// Only the current motion analysis counts; older versions show as Re-Analyze.
	const motion = (p.motion && p.motion.version === MOTION_VERSION && Array.isArray(p.motion.steps) ? p.motion : null) as MotionAnalysis | null;
	const user = s.userId ? ((await User.findById(s.userId, { username: 1 }).lean()) as any) : null;

	let charts = null;
	if (fp) {
		// Log-spaced spectrum points (≈400) keep the chart light.
		const psdX: number[] = [];
		const psdY: number[] = [];
		let lastF = 0;
		fp.psdDb.forEach((v, k) => {
			const f = k * fp.psdHzStep;
			if (f < 50) return;
			if (f < lastF * 1.01) return;
			lastF = f;
			psdX.push(Math.round(f));
			psdY.push(v);
		});
		charts = {
			envT: fp.envDb.map((_, i) => Math.round(i * FRAME_S * 100) / 100),
			envDb: fp.envDb,
			psdX,
			psdY,
			summary: fp.summary,
			durationS: fp.durationS,
			// null on fingerprints made before analysis v2 (codec not recorded then).
			lossless: fp.lossless ?? null,
			maxHz: fp.maxHz ?? 16_000
		};
	}

	const durationS = fp?.durationS ?? p.analysis?.durationS ?? 0;
	const rv = raw.review ?? null;

	// Over this SPU's earlier usable recordings analyzed with the current motion version:
	// the median length of each step group, and the median hold-hum relDb per pause
	// (keyed to the group the pause follows).
	let earlier: { n: number; byGroup: Record<number, number>; humByPause: Record<number, number> } | null = null;
	if (motion && s.spuUdi && s.createdAt) {
		const rows = (await ValidationSession.find({
			_id: { $ne: s._id },
			type: 'sonic',
			spuUdi: s.spuUdi,
			createdAt: { $lt: s.createdAt },
			'results.0.rawData.assay': SONIC_ASSAY,
			'results.0.rawData.review.status': { $ne: 'unusable' },
			'results.0.processedData.motion.version': MOTION_VERSION,
			'results.0.processedData.motion.groups.0': { $exists: true }
		})
			.select('results.processedData.motion.groups results.processedData.motion.holdHum')
			.lean()) as any[];
		if (rows.length) {
			const lengths = new Map<number, number[]>();
			const hums = new Map<number, number[]>();
			for (const r of rows) {
				const mo = r.results?.[0]?.processedData?.motion ?? {};
				const hh = (Array.isArray(mo.holdHum) ? mo.holdHum : []) as any[];
				pauseKeys(mo.groups ?? [], hh).forEach((key, i) => {
					const rel = hh[i]?.relDb;
					if (key == null || typeof rel !== 'number' || !Number.isFinite(rel)) return;
					const list = hums.get(key) ?? [];
					list.push(rel);
					hums.set(key, list);
				});
				for (const g of (mo.groups ?? []) as any[]) {
					if (!g?.matched || typeof g.durationS !== 'number') continue;
					const list = lengths.get(g.id) ?? [];
					list.push(g.durationS);
					lengths.set(g.id, list);
				}
			}
			const byGroup: Record<number, number> = {};
			for (const [id, xs] of lengths) {
				const m = median(xs);
				if (m != null) byGroup[id] = Math.round(m * 100) / 100;
			}
			const humByPause: Record<number, number> = {};
			for (const [key, xs] of hums) {
				const m = median(xs);
				if (m != null) humByPause[key] = Math.round(m * 100) / 100;
			}
			earlier = { n: rows.length, byGroup, humByPause };
		}
	}

	const reviewData = {
		durationS,
		envDb: fp?.envDb ?? [],
		frameS: FRAME_S,
		audioSrc: `/validation/sonic/${s._id}/audio`,
		spectroUrl: p.spectrogram?.fileId ? `/validation/sonic/${s._id}/spectrogram.png?v=${p.spectrogram.fileId}` : null,
		spectroTopHz: p.spectrogram?.topHz ?? 16_000,
		review: rv
			? {
					status: rv.status as 'verified' | 'unusable',
					reason: (rv.reason ?? undefined) as string | undefined,
					by: (rv.by ?? undefined) as string | undefined,
					at: rv.at ? new Date(rv.at).toISOString() : undefined
				}
			: null,
		motion,
		earlier
	};

	// Navigation between recordings (same list and order as /validation/sonic): a
	// light projection — no fingerprints or analysis bodies.
	const navRows = (await ValidationSession.find({ type: 'sonic', 'results.0.rawData.assay': SONIC_ASSAY })
		.select('spuUdi createdAt results.rawData.fileName results.rawData.review.status results.processedData.motion.version')
		.sort({ createdAt: -1 })
		.limit(300)
		.lean()) as any[];
	const nav = navRows.map((r) => {
		const rr = r.results?.[0] ?? {};
		const status: 'analyzed' | 'not-analyzed' | 'unusable' =
			rr.rawData?.review?.status === 'unusable'
				? 'unusable'
				: rr.processedData?.motion?.version === MOTION_VERSION
					? 'analyzed'
					: 'not-analyzed';
		return {
			id: r._id as string,
			udi: (r.spuUdi ?? '?') as string,
			at: r.createdAt ? new Date(r.createdAt).toISOString() : null,
			fileName: (rr.rawData?.fileName ?? null) as string | null,
			status
		};
	});

	// Other usable SONIC recordings with motion steps, for "listen to the same moment on
	// other SPUs": only their step times (to map a moment across) and motion window.
	const cmpRows = (await ValidationSession.find({
		_id: { $ne: s._id },
		type: 'sonic',
		'results.0.rawData.assay': SONIC_ASSAY,
		'results.0.rawData.review.status': { $ne: 'unusable' },
		'results.0.processedData.motion.version': MOTION_VERSION,
		'results.0.processedData.motion.steps.0': { $exists: true }
	})
		.select('spuUdi createdAt results.processedData.motion.steps results.processedData.motion.window')
		.sort({ createdAt: -1 })
		.limit(100)
		.lean()) as any[];
	const compare = cmpRows.map((r) => {
		const m = r.results?.[0]?.processedData?.motion ?? {};
		return {
			id: r._id as string,
			udi: (r.spuUdi ?? '?') as string,
			at: r.createdAt ? new Date(r.createdAt).toISOString() : null,
			audioSrc: `/validation/sonic/${r._id}/audio`,
			window: (m.window ?? null) as { startS: number; endS: number } | null,
			steps: ((m.steps ?? []) as any[]).map((x) => ({ index: x.index as number, t0: x.t0 as number, t1: x.t1 as number }))
		};
	});

	return {
		nav: JSON.parse(JSON.stringify(nav)) as typeof nav,
		compare: JSON.parse(JSON.stringify(compare)) as typeof compare,
		review: JSON.parse(JSON.stringify(reviewData)) as typeof reviewData,
		session: {
			id: s._id as string,
			spuId: (s.spuId ?? null) as string | null,
			spuUdi: (s.spuUdi ?? '?') as string,
			at: s.createdAt ? new Date(s.createdAt).toISOString() : null,
			recordedBy: user?.username ?? null,
			fileName: (raw.fileName ?? null) as string | null,
			size: (raw.size ?? null) as number | null,
			notes: (raw.notes ?? null) as string | null,
			assay: (raw.assay ?? null) as string | null,
			url: raw.r2Key ? await recordingUrl(raw.r2Key) : null,
			analysis: p.analysis ? JSON.parse(JSON.stringify(p.analysis)) : null
		},
		charts: charts ? (JSON.parse(JSON.stringify(charts)) as typeof charts) : null,
		tickS: TICK_S
	};
};

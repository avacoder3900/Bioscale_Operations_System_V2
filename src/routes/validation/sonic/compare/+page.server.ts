import { requirePermission } from '$lib/server/permissions';
import { connectDB, ValidationSession } from '$lib/server/db';
import { loadFingerprints } from '$lib/server/sonic/analyze';
import { compareFingerprints } from '$lib/server/sonic/compare';
import { TICK_S } from '$lib/server/sonic/constants';
import type { MotionAnalysis } from '$lib/sonic-motion';
import type { MotionCompareRecording } from '$lib/sonic-motion-compare';
import type { PageServerLoad } from './$types';

/**
 * Sonic compare (VALIDATION-08 §8.3): line up analyzed recordings and show how they differ.
 * Everything is computed from stored analysis; no audio is touched here.
 *
 * 2026-12-16 overhaul: loudness and tone colour depend on where the SPU sits, not on the SPU
 * (86 recordings), so nothing here compares absolute loudness or tone colour any more. The
 * page shows motion timing and the hold-hum pattern (results[0].processedData.motion), motor
 * pitch, and loudness relative to each recording's own median. The section scorecard and
 * envelopes that compareFingerprints() still computes are not sent.
 *
 *   ?ids=a,b,c              recordings to compare (2+)
 */
/** Each fingerprint is ~150 KB and the compare is O(n²) in places; keep a request bounded. */
const MAX_COMPARE = 30;

/** Recording times are shown in lab time, whatever zone the server runs in. */
const LAB_TIME_ZONE = 'America/Chicago';
const labTime = new Intl.DateTimeFormat('en-US', {
	timeZone: LAB_TIME_ZONE,
	month: 'short',
	day: 'numeric',
	year: 'numeric',
	hour: '2-digit',
	minute: '2-digit',
	hourCycle: 'h23'
});
/** "Dec 9 2026 22:42" */
const labStamp = (iso: string) => {
	const p = Object.fromEntries(labTime.formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
	return `${p.month} ${p.day} ${p.year} ${p.hour}:${p.minute}`;
};

/** "BT-M01-0000-0210" → "SPU 210" (the number people call the unit by); anything else unchanged. */
const spuShort = (udi: string) => {
	const m = /-0*(\d+)$/.exec(udi);
	return m ? `SPU ${m[1]}` : udi;
};

const r1 = (v: number | null) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10) / 10);

const median = (xs: number[]) => {
	if (!xs.length) return null;
	const s = [...xs].sort((a, b) => a - b);
	const m = s.length >> 1;
	return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** A recording marked unusable (SONIC workflow step 5) never takes part in a comparison. */
const USABLE = { 'results.0.rawData.review.status': { $ne: 'unusable' } };

export const load: PageServerLoad = async ({ locals, url }) => {
	requirePermission(locals.user, 'spu:read');
	await connectDB();

	// Picker: every analyzed, usable recording, without fingerprints.
	const available = ((await ValidationSession.find({ type: 'sonic', 'results.0.processedData.fingerprint': { $type: 'object' }, ...USABLE })
		.select('spuUdi createdAt results.rawData.assay results.rawData.fileName results.processedData.analysis.lossless')
		.sort({ createdAt: -1 })
		.limit(300)
		.lean()) as any[]).map((s) => ({
		id: s._id as string,
		spuUdi: (s.spuUdi ?? '?') as string,
		short: spuShort((s.spuUdi ?? '?') as string),
		assay: (s.results?.[0]?.rawData?.assay ?? null) as string | null,
		fileName: (s.results?.[0]?.rawData?.fileName ?? null) as string | null,
		lossless: (s.results?.[0]?.processedData?.analysis?.lossless ?? null) as boolean | null,
		at: s.createdAt ? new Date(s.createdAt).toISOString() : null
	}));

	const ids = [...new Set((url.searchParams.get('ids') ?? '').split(',').map((s) => s.trim()).filter(Boolean))];
	const base = { available, ids, tickS: TICK_S, motionRecordings: [] as MotionCompareRecording[], motionMissing: null as string | null };
	if (ids.length < 2) return { ...base, result: null, error: null };
	if (ids.length > MAX_COMPARE) return { ...base, result: null, error: `Compare at most ${MAX_COMPARE} recordings at a time (${ids.length} selected).` };

	// loadFingerprints() already skips unusable recordings.
	const chosen = await loadFingerprints({ _id: { $in: ids } });
	const byId = new Map(chosen.map((c) => [c.id, c]));
	const rows = ids.map((id) => byId.get(id)).filter((r): r is NonNullable<typeof r> => !!r);
	const missing = ids.filter((id) => !byId.has(id));

	// Why each left-out recording is missing: marked unusable, or not analyzed yet (or gone).
	let leftOut: string | null = null;
	if (missing.length) {
		const unusable = new Set(
			((await ValidationSession.find({ _id: { $in: missing }, type: 'sonic', 'results.0.rawData.review.status': 'unusable' }).select('_id').lean()) as any[]).map(
				(s) => s._id as string
			)
		);
		const nUnusable = missing.filter((id) => unusable.has(id)).length;
		const nOther = missing.length - nUnusable;
		leftOut = [
			nUnusable ? `${nUnusable} selected recording${nUnusable === 1 ? ' is' : 's are'} marked unusable and left out.` : null,
			nOther ? `${nOther} selected recording${nOther === 1 ? ' is' : 's are'} not analyzed yet and left out.` : null
		]
			.filter(Boolean)
			.join(' ');
	}

	if (rows.length < 2) return { ...base, result: null, error: leftOut ? `Need at least two analyzed recordings. ${leftOut}` : 'Need at least two analyzed recordings.' };

	// Motion analysis for the same recordings: only what the motion cards read.
	const motionDocs = (await ValidationSession.find({ _id: { $in: rows.map((r) => r.id) } })
		.select(
			[
				'results.processedData.motion.version',
				'results.processedData.motion.at',
				'results.processedData.motion.check',
				'results.processedData.motion.window',
				'results.processedData.motion.groups',
				'results.processedData.motion.holdHum',
				'results.processedData.motion.matched'
			].join(' ')
		)
		.lean()) as any[];
	const motionById = new Map(motionDocs.map((d) => [d._id as string, (d.results?.[0]?.processedData?.motion ?? null) as Partial<MotionAnalysis> | null]));

	const labelCount = new Map<string, number>();
	rows.forEach((r) => labelCount.set(r.spuUdi, (labelCount.get(r.spuUdi) ?? 0) + 1));
	const items = rows.map((r) => ({
		id: r.id,
		label: (labelCount.get(r.spuUdi) ?? 0) > 1 && r.at ? `${spuShort(r.spuUdi)} (${labStamp(r.at)})` : spuShort(r.spuUdi),
		fp: r.fp
	}));

	const motionRecordings: MotionCompareRecording[] = [];
	const noMotion: string[] = [];
	for (const r of rows) {
		const label = r.at ? `${spuShort(r.spuUdi)} · ${labStamp(r.at)}` : spuShort(r.spuUdi);
		const m = motionById.get(r.id);
		if (!m || !Array.isArray(m.groups)) {
			noMotion.push(label);
			continue;
		}
		const motion = JSON.parse(JSON.stringify({ ...m, segments: [], steps: [], holdHum: m.holdHum ?? [] })) as MotionAnalysis;
		motionRecordings.push({ id: r.id, label, spuUdi: r.spuUdi === '?' ? null : r.spuUdi, recordedAt: r.at, motion });
	}
	const motionMissing = noMotion.length ? `Re-Analyze For Motion Timing: ${noMotion.join(', ')}` : null;

	let c;
	try {
		c = compareFingerprints(items);
	} catch (err) {
		return { ...base, motionRecordings, motionMissing, result: null, error: err instanceof Error ? err.message : String(err) };
	}

	// Running stretches of the reference/group, for grey shading.
	const shade: [number, number][] = [];
	c.ref.active.forEach((on, k) => {
		if (!on) return;
		const a = c.t[k] - 0.25;
		const last = shade[shade.length - 1];
		if (last && Math.abs(last[1] - a) < 1e-6) last[1] = c.t[k] + 0.25;
		else shade.push([a, c.t[k] + 0.25]);
	});

	return {
		...base,
		motionRecordings,
		motionMissing,
		error: leftOut,
		result: {
			mode: c.mode,
			against: c.against,
			items: rows.map((r, i) => ({
				id: r.id,
				label: items[i].label,
				spuUdi: r.spuUdi,
				spuId: r.spuId,
				assay: r.assay,
				fileName: r.fileName,
				offset: Math.round(c.offsets[i] * 100) / 100
			})),
			window: c.window.map((v) => Math.round(v * 10) / 10) as [number, number],
			t: c.t,
			shade,
			series: c.series.map((s) => {
				// Loudness relative to the recording's own median: placement moves the whole curve, so only its shape is compared.
				const own = median(s.levelSmooth.filter((v) => Number.isFinite(v)));
				return {
					levelRel: s.levelSmooth.map((v) => (own == null ? null : r1(v - own))),
					domHz: s.domHz.map((v) => (v == null ? null : Math.round(v)))
				};
			}),
			sim: c.sim.map((s) => ({
				dHz: s.dHz.map((v) => (v == null ? null : Math.round(v))),
				avgAbsHz: r1(s.avgAbsHz),
				avgAbsPct: r1(s.avgAbsPct),
				matchPct: s.matchPct == null ? null : Math.round(s.matchPct),
				medianHz: s.medianHz == null ? null : Math.round(s.medianHz)
			})),
			phases: c.phases.map(([a, b]) => [r1(a), r1(b)] as [number, number]),
			phaseHz: c.pstats.map((row) => row.map((p) => (p.hz == null ? null : Math.round(p.hz))))
		}
	};
};

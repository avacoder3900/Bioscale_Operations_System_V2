/**
 * Read-only export of what BIMS computed about one Sonic recording, shaped for an
 * MCP client (Claude) to analyse on its own. Pure functions: no DB, no writes.
 *
 * Input is a lean `ValidationSession` doc with `type: 'sonic'`:
 *   results[0].rawData       fileName, notes, via, review (unusable), microphone?
 *   results[0].processedData analysis, fingerprint, motion ($lib/sonic-motion)
 *
 * Recordings analyzed before the motion analysis (2026-12-16) have no `motion`:
 * their motion fields are null until they are re-analyzed.
 *
 * Fingerprint series are per BIN_S bin: bin i covers [i·binS, (i+1)·binS).
 * Levels are dBFS (rounded to 0.1 dB), frequencies Hz (rounded to 1 Hz).
 */
import { THIRD_OCT_LOSSLESS } from './constants';
import type { Fingerprint } from './features';
import type { MotionAnalysis, MotionStep } from '$lib/sonic-motion';

export type ExportDetail = 'summary' | 'full';

const r1 = (v: number | null | undefined): number | null =>
	typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 10) / 10 : null;
const r0 = (v: number | null | undefined): number | null =>
	typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null;
const r2 = (v: number | null | undefined): number | null =>
	typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 100) / 100 : null;

function finite(xs: ArrayLike<number | null | undefined>): number[] {
	const out: number[] = [];
	for (let i = 0; i < xs.length; i++) {
		const v = xs[i];
		if (typeof v === 'number' && Number.isFinite(v)) out.push(v);
	}
	return out;
}

/** Linear-interpolated quantile, q in 0..1, of an already sorted array. */
function quantileSorted(s: number[], q: number): number | null {
	if (!s.length) return null;
	const pos = (s.length - 1) * q;
	const lo = Math.floor(pos);
	const hi = Math.ceil(pos);
	return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

function mean(xs: number[]): number | null {
	return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}

function std(xs: number[]): number | null {
	const m = mean(xs);
	if (m === null) return null;
	return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length);
}

/** Geometric centre (Hz) of each 1/3-octave band, for `n` bands (21 compressed, 23 lossless). */
export function bandCentersHz(n: number): number[] {
	const out: number[] = [];
	for (let k = 0; k < n && k + 1 < THIRD_OCT_LOSSLESS.length; k++) {
		out.push(Math.round(Math.sqrt(THIRD_OCT_LOSSLESS[k] * THIRD_OCT_LOSSLESS[k + 1])));
	}
	return out;
}

/**
 * Bins belonging to [t0, t1): those whose midpoint falls inside. A span shorter
 * than one bin gets the single bin containing its midpoint.
 */
export function binRange(binS: number, nBins: number, t0: number, t1: number): [number, number] {
	if (!(binS > 0) || nBins <= 0 || !(t1 > t0)) return [0, 0];
	let a = Math.ceil(t0 / binS - 0.5);
	let b = Math.ceil(t1 / binS - 0.5); // exclusive
	a = Math.max(0, Math.min(nBins, a));
	b = Math.max(0, Math.min(nBins, b));
	if (b <= a) {
		const mid = Math.floor((t0 + t1) / 2 / binS);
		if (mid < 0 || mid >= nBins) return [0, 0];
		return [mid, mid + 1];
	}
	return [a, b];
}

export interface StepMetrics {
	index: number;
	kind: string;
	label: string;
	short: string | null;
	/** Both edges sit on detected motion edges; false = estimated inside its group. */
	measured: boolean | null;
	t0: number | null;
	t1: number | null;
	durationS: number | null;
	bins: number;
	level: {
		meanDb: number | null;
		maxDb: number | null;
		p10Db: number | null;
		p90Db: number | null;
		stdDb: number | null;
	};
	medianDomHz: number | null;
	/** Mean 1/3-octave level per band, dB; labels in the record's `bandCentersHz`. */
	bandsDb: (number | null)[];
}

type Step = Pick<MotionStep, 'index' | 'kind' | 'label' | 't0' | 't1'> & Partial<Pick<MotionStep, 'short' | 'measured'>>;

/** Aggregate the fingerprint's per-bin series over one placed step. */
export function stepMetrics(fp: Pick<Fingerprint, 'binS' | 'levelDb' | 'domHz' | 'bands'>, step: Step): StepMetrics {
	const nBins = fp.levelDb?.length ?? 0;
	const [a, b] = binRange(fp.binS, nBins, step.t0, step.t1);
	const levels = finite(fp.levelDb.slice(a, b));
	const sorted = [...levels].sort((x, y) => x - y);
	const dom = finite((fp.domHz ?? []).slice(a, b)).sort((x, y) => x - y);
	const nBands = fp.bands?.[0]?.length ?? 0;
	const bandsDb: (number | null)[] = [];
	for (let k = 0; k < nBands; k++) {
		const col = finite((fp.bands ?? []).slice(a, b).map((row) => row?.[k]));
		bandsDb.push(r1(mean(col)));
	}
	return {
		index: step.index,
		kind: step.kind,
		label: step.label,
		short: step.short ?? null,
		measured: typeof step.measured === 'boolean' ? step.measured : null,
		t0: r2(step.t0),
		t1: r2(step.t1),
		durationS: r2(step.t1 - step.t0),
		bins: b - a,
		level: {
			meanDb: r1(mean(levels)),
			maxDb: r1(sorted.length ? sorted[sorted.length - 1] : null),
			p10Db: r1(quantileSorted(sorted, 0.1)),
			p90Db: r1(quantileSorted(sorted, 0.9)),
			stdDb: r1(std(levels))
		},
		medianDomHz: r0(quantileSorted(dom, 0.5)),
		bandsDb
	};
}

function exportCheck(c: MotionAnalysis['check']) {
	return {
		peakDbfs: r1(c.peakDbfs),
		clippedSamples: c.clippedSamples ?? null,
		roomDb: r1(c.roomDb),
		motionDb: r1(c.motionDb),
		motionOverRoomDb: r1(c.motionOverRoomDb),
		hiss: (c.hiss ?? []).map((h) => ({ t0: r2(h.t0), t1: r2(h.t1), riseDb: r1(h.riseDb) })),
		problems: [...(c.problems ?? [])]
	};
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export function exportRecording(session: any, opts: { detail?: ExportDetail } = {}) {
	const res = session?.results?.[0] ?? {};
	const raw = res.rawData ?? {};
	const pd = res.processedData ?? {};
	const an = pd.analysis ?? {};
	const fp: Fingerprint | undefined = pd.fingerprint ?? undefined;
	const mo: Partial<MotionAnalysis> | null = pd.motion && typeof pd.motion === 'object' ? pd.motion : null;
	const review = raw.review ?? null;
	const nBands = fp?.bands?.[0]?.length ?? 0;
	const centers = bandCentersHz(nBands);
	const motionSteps = Array.isArray(mo?.steps) ? mo!.steps : null;
	const steps = motionSteps ? (fp ? motionSteps.map((s) => stepMetrics(fp, s)) : []) : null;

	const record: Record<string, unknown> = {
		id: session?._id ?? null,
		spuUdi: session?.spuUdi ?? null,
		spuId: session?.spuId ?? null,
		recordedAt: session?.createdAt ? new Date(session.createdAt).toISOString() : null,
		fileName: raw.fileName ?? null,
		via: raw.via ?? null,
		notes: raw.notes ?? null,
		microphone: an.microphone ?? raw.microphone ?? null,
		codec: an.codec ?? null,
		lossless: an.lossless === true,
		sourceRate: an.sourceRate ?? null,
		channels: an.channels ?? null,
		durationS: r2(an.durationS ?? fp?.durationS),
		maxHz: an.maxHz ?? fp?.maxHz ?? null,
		analysisVersion: an.version ?? null,
		analysisError: an.error ?? null,
		unusable: review?.status === 'unusable' ? { reason: review.reason ?? null } : null,
		overall: fp
			? {
					rmsDb: r1(fp.summary?.rmsDb),
					peakDbfs: r1(fp.summary?.peakDbfs),
					noiseFloorDb: r1(fp.summary?.noiseFloorDb),
					centroidHz: r0(fp.summary?.centroidHz),
					rolloffHz: r0(fp.summary?.rolloffHz),
					flatness: typeof fp.summary?.flatness === 'number' ? Math.round(fp.summary.flatness * 1000) / 1000 : null,
					bandLevelsDb: (fp.summary?.bandLevels ?? []).map(r1),
					bandLevelLabels: ['<200 Hz', '200-1k', '1k-4k', '4k-12k', '>12k'],
					tones: (fp.summary?.tones ?? []).map(([hz, d]) => ({ hz: r0(hz), db: r1(d) }))
				}
			: null,
		events: (fp?.events ?? []).map(([start, end, peakDb, meanDb, domHz]) => ({
			startS: r2(start),
			endS: r2(end),
			peakDb: r1(peakDb),
			meanDb: r1(meanDb),
			domHz: r0(domHz)
		})),
		motionVersion: mo?.version ?? null,
		window: mo?.window ? { startS: r2(mo.window.startS), endS: r2(mo.window.endS) } : null,
		check: mo?.check ? exportCheck(mo.check) : null,
		matched: mo?.matched ? { groups: mo.matched.groups, of: mo.matched.of } : null,
		groups: Array.isArray(mo?.groups)
			? mo!.groups.map((g) => ({
					id: g.id,
					steps: g.steps,
					label: g.label,
					t0: r2(g.t0),
					t1: r2(g.t1),
					durationS: r2(g.durationS),
					expectedS: r2(g.expectedS),
					gapBeforeS: r2(g.gapBeforeS),
					expectedGapS: r2(g.expectedGapS),
					matched: g.matched
				}))
			: null,
		holdHum: Array.isArray(mo?.holdHum)
			? mo!.holdHum.map((h) => ({
					t0: r2(h.t0),
					t1: r2(h.t1),
					levelDb: r1(h.levelDb),
					relDb: r1(h.relDb),
					harmonicsDb: (h.harmonicsDb ?? []).map(r1)
				}))
			: null,
		bandCentersHz: centers,
		steps
	};

	if (opts.detail === 'full' && fp) {
		record.series = {
			binS: fp.binS,
			levelDb: (fp.levelDb ?? []).map(r1),
			domHz: (fp.domHz ?? []).map(r0),
			bandsDb: (fp.bands ?? []).map((row) => row.map(r1)),
			psdHzStep: fp.psdHzStep,
			psdDb: (fp.psdDb ?? []).map(r1)
		};
	}
	return record;
}

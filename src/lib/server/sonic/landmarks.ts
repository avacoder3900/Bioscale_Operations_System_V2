/**
 * SONIC step placement from loud landmarks (2026-10-05 rework).
 *
 *   estimateLandmarks  the analysis' first guess: the plan's sequence of landmarks
 *                      matched to the recording's sequence of loud stretches (expected
 *                      lengths and gaps from the measured timeline when one exists).
 *                      Each estimate says whether it was found in the sound or only
 *                      predicted. A person can then adjust any of them.
 *   measuredDurations  the real duration of every step, as the median over other
 *                      verified recordings (confirmed placements preferred) —
 *                      replaces the firmware timing model, which is wrong and wrong
 *                      differently for moves (fast) and oscillations (slow).
 *   placementAlignment the placed steps as an Alignment over the fixed (modelled)
 *                      plan time, so the anomaly checks and reference comparison
 *                      work unchanged and stay comparable across recordings.
 */
import { ValidationSession } from '$lib/server/db';
import { placeSteps, planToRecording, type Landmark, type PlacedStep } from '$lib/sonic-placement';
import type { Spectrogram } from './spectrogram';
import { planSteps, type Timeline } from './timeline';
import { SPECTRO_EDGES } from './spectrogram';
import { fitCorrelation, frameAt, levelDb, ALIGN_LOW_CORR, type Alignment } from './window';

const SEG_ON = 0.35; // a frame is "loud" above this, on the window's 0..1 loudness scale
const SEG_MIN_S = 0.3;
const SEG_MERGE_GAP_S = 0.6; // an oscillation can dip quiet for a moment
const MIN_RECORDINGS_FOR_MEASURED = 3;

export interface Segment {
	t0: number;
	t1: number;
}

const r2 = (v: number) => Math.round(v * 100) / 100;

/** Loud runs of spectrogram frames (50 ms) in the window, gaps up to mergeGapS joined. */
function loudRuns(s: Spectrogram, startS: number, endS: number, mergeGapS: number, minS: number): Segment[] {
	const fa = Math.max(0, frameAt(s, startS));
	const fz = Math.min(s.frames - 1, frameAt(s, endS));
	const L: { t: number; L: number }[] = [];
	for (let f = fa; f <= fz; f++) {
		const v = levelDb(s, f);
		if (Number.isFinite(v)) L.push({ t: s.t0 + f * s.frameS, L: v });
	}
	if (!L.length) return [];
	const sorted = L.map((c) => c.L).sort((x, y) => x - y);
	const lo = sorted[Math.floor(sorted.length * 0.1)];
	const hi = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
	const on = (v: number) => (hi > lo ? (v - lo) / (hi - lo) : 0) >= SEG_ON;
	const half = s.frameS / 2; // a frame covers its centre ± half a hop
	const raw: Segment[] = [];
	let a: number | null = null;
	let last = 0;
	for (const c of L) {
		if (on(c.L)) {
			if (a == null) a = c.t - half;
			last = c.t + half;
		} else if (a != null) {
			raw.push({ t0: a, t1: last });
			a = null;
		}
	}
	if (a != null) raw.push({ t0: a, t1: last });
	const merged: Segment[] = [];
	for (const g of raw) {
		const prev = merged[merged.length - 1];
		if (prev && g.t0 - prev.t1 <= mergeGapS) prev.t1 = g.t1;
		else merged.push({ ...g });
	}
	return merged
		.filter((g) => g.t1 - g.t0 >= minS)
		.map((g) => ({ t0: r2(Math.max(startS, g.t0)), t1: r2(Math.min(endS, g.t1)) }));
}

/** Stretches of the window that are clearly louder than its quiet level. */
export function detectSegments(s: Spectrogram, startS: number, endS: number): Segment[] {
	return loudRuns(s, startS, endS, SEG_MERGE_GAP_S, SEG_MIN_S);
}

/**
 * Default real-speed factors vs the firmware model, until measured durations
 * exist (2026-10-05, 11 units): ±2000 µm moves take ~1.6 s for a modelled 3.2 s,
 * oscillations ~1.2× their modelled time.
 */
// Oscillations: 1.2 until 2026-12-15, when the measured 1.2 turned out to include the home after
// each oscillation (BIMS-started runs); the oscillations themselves run 1.02–1.03× the model.
const KIND_FACTOR: Record<string, number> = { move: 0.5, oscillate: 1.025, delay: 1, start: 1, finish: 1, other: 1 };

/** Expected real duration of every step: measured when known, else firmware × kind factor. */
export function expectedDurations(tl: Timeline, measured: (number | null)[] | null): number[] {
	return tl.steps.map((st, i) => {
		const m = measured?.[i];
		if (m != null && Number.isFinite(m) && m > 0) return m;
		const nominal = st.t1 - st.t0;
		if (st.kind === 'repeat' && st.pattern?.length && st.parts.length) {
			// One repetition = its inner moves (fast) + waits; the pattern stores loudness, so
			// treat any inner segment with loudness > 0 as a move.
			const one = st.pattern.reduce((sum, seg) => sum + seg.d * (seg.loudness > 0 ? KIND_FACTOR.move : 1), 0);
			return one * st.parts.length;
		}
		return nominal * (KIND_FACTOR[st.kind] ?? 1);
	});
}

// Sequence-matching costs (relative errors; see estimateLandmarks).
const SHARE_GAP_S = 1.0; // landmarks this close in the plan may share one loud stretch
const W_DUR = 1.0;
const W_GAP = 1.0;
const W_LEAD = 0.2;
const SKIP_SEGMENT = 0.15; // a loud stretch that is no landmark (an audible small move, a noise)
const MISS_LANDMARK = 2.0;

/**
 * First guess at every landmark, by matching the plan's sequence of landmarks to
 * the recording's sequence of loud stretches in one go (dynamic programming):
 *   - each landmark has an expected length, and consecutive landmarks an expected
 *     gap (the steps between them), from the measured timeline or the defaults;
 *   - landmarks that follow each other with no real gap (an oscillation running
 *     straight into a move) may SHARE one stretch — it is split by expected length;
 *   - a stretch that is no landmark can be skipped at a small cost, and a landmark
 *     can be missing (the run was cut short) at a large one — nothing is squeezed.
 * Cost = how far each stretch's length and each gap are from expected, relative.
 * Estimates are marked found: true; a missing landmark is predicted from its
 * neighbours and marked found: false. Everything here is a starting point the
 * person reviewing can adjust.
 */
export function estimateLandmarks(
	s: Spectrogram,
	tl: Timeline,
	startS: number,
	endS: number,
	durations: (number | null)[] | null,
	opts: { beepEndS?: number | null } = {}
): { landmarks: Landmark[]; segments: Segment[] } {
	const exp = expectedDurations(tl, durations);
	const lm = tl.steps.map((st, i) => ({ st, i })).filter((x) => x.st.landmark);
	// The run's motion starts after the start beep (2026-12-15): sounds before it (the
	// stage homing, the cartridge going in) are no step. Without a beep, the window start.
	const runS = opts.beepEndS != null && opts.beepEndS > startS && opts.beepEndS < endS ? opts.beepEndS : startS;
	const segs = detectSegments(s, runS, endS);
	const K = lm.length;
	const J = segs.length;
	// Sounding tail of landmark k: small moves/oscillations that follow it with no wait
	// in between are heard as part of the same stretch (237: the −1750 µm move runs
	// straight into a 2-cycle oscillation and a 550 µm move, one 2.5 s sound).
	const ext: number[] = lm.map((x, k) => {
		const until = k + 1 < K ? lm[k + 1].i : tl.steps.length;
		let t = 0;
		for (let i = x.i + 1; i < until; i++) {
			const kind = tl.steps[i].kind;
			if (kind !== 'move' && kind !== 'oscillate') break;
			t += exp[i];
		}
		return t;
	});
	// Expected silent-ish gap after landmark k (the rest of the steps before landmark k+1), and lead before landmark 0.
	const gap: number[] = [];
	for (let k = 0; k < K - 1; k++) {
		let g = 0;
		for (let i = lm[k].i + 1; i < lm[k + 1].i; i++) g += exp[i];
		gap.push(Math.max(0, g - ext[k]));
	}
	let lead = 0;
	// From the beep, the START TEST step is already over.
	for (let i = 0; i < (lm[0]?.i ?? 0); i++) if (!(runS > startS && tl.steps[i].kind === 'start')) lead += exp[i];
	const e = lm.map((x) => exp[x.i]);
	const rel = (actual: number, want: number) => Math.abs(actual - want) / (1 + want);

	if (!K) return { landmarks: [], segments: segs };
	// State: landmark k is on segment j, in a group (sharing j) that began at landmark g0.
	// dp key = k*J*K + j*K + g0 ; value = cost. Missing landmarks are handled by letting a
	// transition skip one or more landmarks (their expected time folds into the gap).
	const INF = 1e18;
	const idx = (k: number, j: number, g0: number) => (k * J + j) * K + g0;
	const dp = new Float64Array(K * Math.max(J, 1) * K).fill(INF);
	const back = new Int32Array(K * Math.max(J, 1) * K).fill(-1);
	const groupLen = (g0: number, k: number) => {
		let t = 0;
		for (let q = g0; q <= k; q++) t += e[q] + ext[q] + (q < k ? gap[q] : 0);
		return t;
	};
	const closeCost = (j: number, g0: number, k: number) => W_DUR * rel(segs[j].t1 - segs[j].t0, groupLen(g0, k));
	if (!J) {
		return { landmarks: [], segments: segs };
	}
	// Start: the first placed landmark k0 (k0 > 0 means landmarks 0..k0-1 are missing).
	for (let k0 = 0; k0 < K; k0++) {
		let leadK = lead;
		for (let q = 0; q < k0; q++) leadK += e[q] + ext[q] + gap[q];
		for (let j = 0; j < J; j++) {
			const c = k0 * MISS_LANDMARK + W_LEAD * rel(Math.max(0, segs[j].t0 - runS), leadK) + j * SKIP_SEGMENT;
			const id = idx(k0, j, k0);
			if (c < dp[id]) {
				dp[id] = c;
				back[id] = -2; // start
			}
		}
	}
	for (let k = 0; k < K; k++) {
		for (let j = 0; j < J; j++) {
			for (let g0 = 0; g0 <= k; g0++) {
				const cur = dp[idx(k, j, g0)];
				if (cur >= INF) continue;
				const from = idx(k, j, g0);
				// (a) next landmark shares this stretch.
				if (k + 1 < K && gap[k] <= SHARE_GAP_S) {
					const id = idx(k + 1, j, g0);
					if (cur < dp[id]) {
						dp[id] = cur;
						back[id] = from;
					}
				}
				// (b) the next placed landmark (k + 1 + miss) starts a new group on a later stretch.
				for (let miss = 0; k + 1 + miss < K && miss <= 3; miss++) {
					const kn = k + 1 + miss;
					let g = gap[k];
					for (let q = k + 1; q < kn; q++) g += e[q] + ext[q] + gap[q];
					const base = cur + closeCost(j, g0, k) + miss * MISS_LANDMARK;
					for (let jn = j + 1; jn < J; jn++) {
						const c = base + W_GAP * rel(segs[jn].t0 - segs[j].t1, g) + (jn - j - 1) * SKIP_SEGMENT;
						const id = idx(kn, jn, kn);
						if (c < dp[id]) {
							dp[id] = c;
							back[id] = from;
						}
					}
				}
			}
		}
	}
	// End: the last placed landmark (any after it are missing — a cut-short run).
	let best = INF;
	let bestId = -1;
	for (let k = 0; k < K; k++) {
		for (let j = 0; j < J; j++) {
			for (let g0 = 0; g0 <= k; g0++) {
				const cur = dp[idx(k, j, g0)];
				if (cur >= INF) continue;
				const c = cur + closeCost(j, g0, k) + (K - 1 - k) * MISS_LANDMARK + (J - 1 - j) * SKIP_SEGMENT;
				if (c < best) {
					best = c;
					bestId = idx(k, j, g0);
				}
			}
		}
	}
	// Backtrack: which stretch each placed landmark is on.
	const segOf = new Array<number>(K).fill(-1);
	for (let id = bestId; id >= 0; ) {
		const k = Math.floor(id / (J * K));
		const j = Math.floor((id % (J * K)) / K);
		segOf[k] = j;
		const prev = back[id];
		if (prev === -2) break;
		id = prev;
	}
	// Times: each stretch split among the landmarks sharing it, in proportion to expected length.
	const t0 = new Array<number>(K).fill(NaN);
	const t1 = new Array<number>(K).fill(NaN);
	for (let k = 0; k < K; ) {
		const j = segOf[k];
		if (j < 0) {
			k++;
			continue;
		}
		let m = k;
		while (m + 1 < K && segOf[m + 1] === j) m++;
		const total = groupLen(k, m);
		const seg = segs[j];
		const scale = total > 0 ? (seg.t1 - seg.t0) / total : 0;
		let t = seg.t0;
		for (let q = k; q <= m; q++) {
			t0[q] = t;
			t += e[q] * scale;
			t1[q] = t;
			t += ext[q] * scale; // its sounding tail
			if (q < m) t += gap[q] * scale;
		}
		k = m + 1;
	}
	// With a start beep, the oscillations are found from it in turn (their timing after
	// the beep is the firmware's, within ~0.5 s across units), and any other landmark the
	// matching put out of order between them is predicted instead.
	const found = segOf.map((j) => j >= 0);
	const anchored = runS > startS ? anchorOscillations(s, lm.map((x) => x.st), runS, endS) : null;
	if (anchored) {
		for (const [k, v] of anchored) {
			t0[k] = v.t0;
			t1[k] = v.t1;
			found[k] = v.found;
		}
		let prevEnd = runS;
		for (let k = 0; k < K; k++) {
			if (anchored.has(k)) {
				prevEnd = t1[k];
				continue;
			}
			let n = k + 1;
			while (n < K && !anchored.has(n)) n++;
			const nextStart = n < K ? t0[n] : endS;
			if (!(Number.isFinite(t0[k]) && t0[k] >= prevEnd - 0.05 && t1[k] <= nextStart + 0.05)) {
				t0[k] = NaN;
				t1[k] = NaN;
				found[k] = false;
			} else prevEnd = t1[k];
		}
	}
	// Missing landmarks: predicted from the nearest placed neighbours at expected durations.
	for (let k = 0; k < K; k++) {
		if (Number.isFinite(t0[k])) continue;
		let p = k - 1;
		while (p >= 0 && !Number.isFinite(t0[p])) p--;
		let start: number;
		if (p >= 0) {
			start = t1[p];
			for (let q = p; q < k; q++) start += ext[q] + gap[q] + (q > p ? e[q] : 0);
		} else {
			let n = k + 1;
			while (n < K && !Number.isFinite(t0[n])) n++;
			start = n < K ? t0[n] : runS + lead;
			for (let q = k; q < n; q++) start -= e[q] + ext[q] + gap[q];
		}
		t0[k] = start;
		t1[k] = start + e[k];
	}
	if (!anchored) refineOscillations(s, lm.map((x) => x.st), segOf, t0, t1, runS, endS);
	const landmarks: Landmark[] = lm.map((x, k) => ({
		step: x.st.index,
		t0: r2(t0[k]),
		t1: r2(Math.max(t1[k], t0[k] + 0.05)),
		source: 'estimate',
		found: found[k]
	}));
	return { landmarks, segments: segs };
}

/**
 * Oscillation edges (2026-12-15). An oscillation starts with a sharp jump in level
 * (≈ +10 dB in 50 ms) but there is no silence after it: on BIMS-started runs the home
 * that follows sounds only 2–3 dB quieter, so a loudness stretch swallows it.
 *   start: the biggest rise (0.3 s after vs 0.3 s before, ≥ 3 dB) within 1 s of the estimate;
 *   end:   the biggest fall (≥ 1.5 dB) between 0.95× and 1.3× the modelled length after
 *          the start, else the modelled length × OSC_REAL_FACTOR.
 * Level is 150–6000 Hz (the motion band) on the 50 ms spectrogram frames. Measured on
 * fw 110 overnight runs: real oscillations last 1.02–1.03× the firmware model.
 */
const OSC_REAL_FACTOR = 1.025;
const EDGE_WIN_S = 0.3;
const RISE_MIN_DB = 3;
const FALL_MIN_DB = 1.5;

function motionLevels(s: Spectrogram, fa: number, fz: number): Float64Array {
	const out = new Float64Array(Math.max(0, fz - fa + 1));
	for (let f = fa; f <= fz; f++) {
		let p = 0;
		for (let b = 0; b < s.bands; b++) if (SPECTRO_EDGES[b] >= 150 && SPECTRO_EDGES[b + 1] <= 6000) p += 10 ** (s.db[f * s.bands + b] / 10);
		out[f - fa] = 10 * Math.log10(p + 1e-20);
	}
	return out;
}

/** 0.3 s means before and after every frame boundary in [a, b]. */
function edgeProfile(s: Spectrogram, a: number, b: number): { t: number; before: number; after: number }[] {
	const w = Math.max(1, Math.round(EDGE_WIN_S / s.frameS));
	const fa = Math.max(0, frameAt(s, a) - w);
	const fz = Math.min(s.frames - 1, frameAt(s, b) + w);
	if (fz - fa < 2 * w + 1) return [];
	const L = motionLevels(s, fa, fz);
	const out: { t: number; before: number; after: number }[] = [];
	for (let i = w; i + w <= L.length; i++) {
		const t = s.t0 + (fa + i) * s.frameS - s.frameS / 2; // boundary between frames i−1 and i
		if (t < a || t > b) continue;
		let before = 0;
		let after = 0;
		for (let q = i - w; q < i; q++) before += L[q];
		for (let q = i; q < i + w; q++) after += L[q];
		out.push({ t, before: before / w, after: after / w });
	}
	return out;
}


/** An oscillation's edges: start searched in [a, b], end near start + model × OSC_REAL_FACTOR. */
function oscEdges(s: Spectrogram, a: number, b: number, model: number, endS: number): { t0: number; t1: number; found: boolean } | null {
	// Start: the first boundary where the level jumps (≥ 3 dB over 0.3 s, ≥ 6 dB to the
	// median of what follows) into a level that holds for most of the oscillation: a short
	// move before it fails "holds", a louder home after it starts later.
	const w = Math.max(1, Math.round(EDGE_WIN_S / s.frameS));
	const hold = Math.max(w, Math.round((0.8 * model) / s.frameS));
	const fa = Math.max(0, frameAt(s, a) - w);
	const fz = Math.min(s.frames - 1, frameAt(s, Math.min(endS, b)) + hold);
	if (fz - fa < w + hold) return null;
	const L = motionLevels(s, fa, fz);
	let start: number | null = null;
	for (let i = w; i + hold <= L.length; i++) {
		const t = s.t0 + (fa + i) * s.frameS - s.frameS / 2;
		if (t < a) continue;
		if (t > b) break;
		let before = 0;
		let after = 0;
		for (let q = i - w; q < i; q++) before += L[q];
		for (let q = i; q < i + w; q++) after += L[q];
		before /= w;
		after /= w;
		if (after - before < RISE_MIN_DB) continue;
		const med = [...L.subarray(i, i + hold)].sort((x, y) => x - y)[hold >> 1];
		if (after >= med - 3 && med - before >= 6) {
			start = t;
			break;
		}
	}
	if (start == null) return null;
	// End: the level fall (≥ 1.5 dB, a local peak of the fall) nearest the modelled end; else the model.
	const want = start + model * OSC_REAL_FACTOR;
	const falls = edgeProfile(s, start + model * 0.9, Math.min(endS, start + model * 1.3)).filter((p) => p.before - p.after >= FALL_MIN_DB);
	let end = want;
	let bestD = Infinity;
	for (let i = 0; i < falls.length; i++) {
		const f = falls[i];
		const drop = f.before - f.after;
		const prev = falls[i - 1];
		const next = falls[i + 1];
		const peak = (!prev || prev.t < f.t - 0.06 || prev.before - prev.after <= drop) && (!next || next.t > f.t + 0.06 || next.before - next.after < drop);
		if (!peak) continue;
		const d = Math.abs(f.t - want);
		if (d < bestD) {
			bestD = d;
			end = f.t;
		}
	}
	return { t0: r2(start), t1: r2(Math.max(start + 0.05, Math.min(end, endS))), found: true };
}

/** Without a start beep: each matched oscillation's edges, searched around its estimate. */
function refineOscillations(s: Spectrogram, steps: Timeline['steps'], segOf: number[], t0: number[], t1: number[], runS: number, endS: number) {
	for (let k = 0; k < steps.length; k++) {
		const st = steps[k];
		if (st.kind !== 'oscillate' || segOf[k] < 0 || !Number.isFinite(t0[k])) continue;
		const model = st.t1 - st.t0;
		const lo = k > 0 && Number.isFinite(t1[k - 1]) ? Math.max(runS, t1[k - 1] - 0.5) : runS;
		const v = oscEdges(s, Math.max(lo, t0[k] - 2), t0[k] + 2 + Math.min(model, 3), model, endS);
		if (!v) continue;
		if (k + 1 < steps.length && Number.isFinite(t0[k + 1]) && v.t1 > t0[k + 1] && t0[k + 1] > v.t0) v.t1 = t0[k + 1];
		t0[k] = v.t0;
		t1[k] = v.t1;
	}
}

/**
 * SONIC oscillations from the start beep (2026-12-15). Measured on fw 110 runs (5 units,
 * BIMS-started): W1 starts 26.7–26.9 s after the beep ends; from each oscillation's end
 * to the next one's start: 47.0–47.2, 6.0–6.1, 25.3–25.5 and 25.7 s. Cartridge runs lack
 * the home after each oscillation (≈ 1–2.4 s shorter gaps), hence the search window of
 * −3.5/+4 s around each expectation. Null when the plan does not have these 5 oscillations.
 */
const OSC_FROM_BEEP_S = 26.8;
const OSC_GAPS_S = [47.1, 6.05, 25.4, 25.7];

function anchorOscillations(s: Spectrogram, steps: Timeline['steps'], beepEndS: number, endS: number): Map<number, { t0: number; t1: number; found: boolean }> | null {
	const osc = steps.map((st, k) => ({ st, k })).filter((x) => x.st.kind === 'oscillate');
	if (osc.length !== OSC_GAPS_S.length + 1) return null;
	const out = new Map<number, { t0: number; t1: number; found: boolean }>();
	let expect = beepEndS + OSC_FROM_BEEP_S;
	for (let j = 0; j < osc.length; j++) {
		const model = osc[j].st.t1 - osc[j].st.t0;
		if (expect >= endS) break;
		const v = oscEdges(s, expect - 3.5, expect + 4 + Math.min(model, 3), model, endS) ?? {
			t0: r2(expect),
			t1: r2(Math.min(endS, expect + model * OSC_REAL_FACTOR)),
			found: false
		};
		out.set(osc[j].k, v);
		if (j < OSC_GAPS_S.length) expect = v.t1 + OSC_GAPS_S[j];
	}
	return out;
}

/** User adjustments win; any landmark the user didn't touch keeps the analysis' estimate. */
export function mergeLandmarks(estimates: Landmark[], user: Landmark[] | null | undefined): Landmark[] {
	if (!user?.length) return estimates;
	const byStep = new Map(user.map((l) => [l.step, { ...l, source: 'user' as const }]));
	const merged = estimates.map((e) => byStep.get(e.step) ?? e);
	for (const u of byStep.values()) if (!merged.some((m) => m.step === u.step)) merged.push(u);
	return merged.sort((a, b) => a.step - b.step);
}

/** The placed steps as an Alignment over the fixed (modelled) plan time. */
export function placementAlignment(s: Spectrogram, tl: Timeline, placed: PlacedStep[], startS: number, endS: number): Alignment {
	const plan = planSteps(tl);
	const gridS = 0.25;
	const warp: number[] = [];
	for (let n = 0; n <= tl.totalS + 1e-9; n += gridS) warp.push(r2(planToRecording(plan, placed, n)));
	const al: Alignment = {
		method: 'landmarks',
		gridS,
		warp,
		offsetS: r2(placed[0]?.t0 ?? startS),
		scale: Math.round(((placed[placed.length - 1]?.t1 ?? endS) - (placed[0]?.t0 ?? startS)) / Math.max(1, tl.totalS) * 10000) / 10000,
		corr: 0,
		quality: 'low'
	};
	al.corr = fitCorrelation(s, tl, al, startS, endS);
	al.quality = al.corr >= ALIGN_LOW_CORR ? 'good' : 'low';
	return al;
}

/** Place every step from the landmarks (measured durations between them). */
export function placeFromLandmarks(tl: Timeline, landmarks: Landmark[], durations: (number | null)[] | null, recordingS: number): PlacedStep[] {
	return placeSteps(planSteps(tl), durations, landmarks, recordingS);
}

/**
 * Real duration of every step: the median over other verified SONIC recordings
 * whose steps were placed from landmarks — confirmed placements only once there are
 * enough of them, otherwise every placed recording. null until there are enough.
 */
export async function measuredDurations(tl: Timeline, excludeId?: string): Promise<{ durations: (number | null)[]; from: number; confirmedOnly: boolean } | null> {
	const rows = (await ValidationSession.find({
		...(excludeId ? { _id: { $ne: excludeId } } : {}),
		type: 'sonic',
		'results.0.rawData.assay': 'SONIC',
		'results.0.rawData.review.status': 'verified',
		'results.0.processedData.windowAnalysis.alignment.method': 'landmarks'
	})
		.select('results.rawData.stepPlacement.confirmed results.processedData.windowAnalysis.steps')
		.limit(200)
		.lean()) as any[];
	const all = rows
		.map((r) => ({ confirmed: !!r.results?.[0]?.rawData?.stepPlacement?.confirmed, steps: r.results?.[0]?.processedData?.windowAnalysis?.steps as any[] | undefined }))
		.filter((r) => Array.isArray(r.steps) && r.steps.length === tl.steps.length);
	const confirmed = all.filter((r) => r.confirmed);
	const use = confirmed.length >= MIN_RECORDINGS_FOR_MEASURED ? confirmed : all;
	if (use.length < MIN_RECORDINGS_FOR_MEASURED) return null;
	const durations = tl.steps.map((_, i) => {
		const ds = use
			.map((r) => r.steps![i])
			.filter((x) => x && x.inRecording !== false && Number.isFinite(x.t0) && Number.isFinite(x.t1) && x.t1 > x.t0)
			.map((x) => x.t1 - x.t0)
			.sort((a, b) => a - b);
		if (ds.length < MIN_RECORDINGS_FOR_MEASURED) return null;
		const m = ds.length >> 1;
		return r2(ds.length % 2 ? ds[m] : (ds[m - 1] + ds[m]) / 2);
	});
	return { durations, from: use.length, confirmedOnly: use === confirmed && confirmed.length >= MIN_RECORDINGS_FOR_MEASURED };
}

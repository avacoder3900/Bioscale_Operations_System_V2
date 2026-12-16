/**
 * Sonic motion analysis (2026-12-16 overhaul). From the decoded recording alone:
 *   1. motion level per 20 ms (broadband 250–2500 Hz, read as a low percentile across
 *      frequency so the motor's holding hum lines don't count as motion);
 *   2. motion segments (where the motor moves);
 *   3. the SONIC BCODE turned into motion groups (steps with no wait between them sound
 *      as one stretch; every REPEAT move is its own group), matched to the segments by
 *      their lengths and the waits between them;
 *   4. the 48 steps placed from those matches;
 *   5. the hum while the motor holds still, per pause (150 Hz multiples);
 *   6. a check of the recording itself: level, clipping, motion above the room, room hiss.
 * Nothing here judges the SPU. See $lib/sonic-motion for the stored shape.
 *
 * Motor timing measured on 9 SPUs × 8 runs (2026-12-09 overnight):
 *   - a MOVE takes |µm| × step_delay_us / 25 000 ms (half of the timing model in timeline.ts);
 *   - an oscillation takes about 1.045 × the timing model;
 *   - a DELAY inside a REPEAT lasts 0.5 s less than written (1500 ms → 1.0 s on every SPU);
 *     other DELAYs last as written;
 *   - remote (run_screen) runs add about 1 s of homing after each oscillation block.
 */
import { MOTION_VERSION, type HissSpan, type HoldHum, type MotionAnalysis, type MotionGroup, type MotionSegment, type MotionStep, type RecordingProblem } from '$lib/sonic-motion';
import { fft, hann } from './fft';
import { stepMs } from './timeline';

export const HOP_S = 0.02;
const NFFT = 4096; // 85 ms at 48 kHz, 11.7 Hz bins: hum lines stay a few bins wide
const MOTION_LO = 250;
const MOTION_HI = 2500;
const MOTION_PCT = 0.3; // 30th percentile across bins: broadband motion lifts it, a few hum lines do not
const HISS_LO = 3500;
const HISS_HI = 12000;
const CLOSE_S = 0.35; // gaps shorter than this inside motion are not pauses (real pauses are ≥ 1 s)
const MIN_SEG_S = 0.1;
const BRIDGE_S = 0.3; // a dip below the motion level shorter than this is still the same move
const EDGE_S = 0.1; // how far a move's start and end may widen while above the lower level
const HOLD_EDGE_S = 0.12;
const MIN_HOLD_S = 0.7;
const HUM_HZ = [150, 300, 450, 600, 750, 900, 1050, 1200, 1350, 1500];
const HISS_RISE_DB = 8;
const HISS_MIN_S = 8;
const HISS_PCT = 0.25;
const HISS_SHAPE_DB = 2; // room hiss: 1–2.5 kHz rises this much more than 250–1000 Hz (measured +3 to +9; motor −2 to −10)
const WHINE_SHAPE_DB = 15; // a high whine: 9–12 kHz rises this much more than 250–1000 Hz
const HISS_PAD_S = 0.5; // motion found this close to room hiss is not trusted
const MAX_SKIP_UNDER_HISS = 24;
const UNMATCHED_UNDER_HISS = 0.5;
const REPEAT_PAUSE_SHORT_S = 0.5;
const OSC_FACTOR = 1.045;

interface Block {
	command: string;
	params?: Record<string, any>;
	count?: number | string;
	code?: Block[];
}

const r2 = (v: number) => Math.round(v * 100) / 100;
const r1 = (v: number) => Math.round(v * 10) / 10;

function percentile(a: ArrayLike<number>, p: number): number {
	const s = Array.from(a).filter(Number.isFinite).sort((x, y) => x - y);
	if (!s.length) return NaN;
	return s[Math.min(s.length - 1, Math.max(0, Math.floor(p * (s.length - 1))))];
}

// ---------------------------------------------------------------- features

interface Features {
	frames: number;
	motion: Float32Array; // dB, 30th percentile of 250–2500 Hz bins
	hiss: Float32Array; // dB, median of 3.5–12 kHz bins
}

/** Per-frame motion and hiss levels (HOP_S apart, frame k centred at k·HOP_S + NFFT/2/sr). */
export function motionFeatures(x: Float32Array, sr: number): Features {
	const hop = Math.round(HOP_S * sr);
	const frames = Math.max(0, Math.floor((x.length - NFFT) / hop) + 1);
	const motion = new Float32Array(frames);
	const hiss = new Float32Array(frames);
	const w = hann(NFFT);
	const re = new Float64Array(NFFT);
	const im = new Float64Array(NFFT);
	const df = sr / NFFT;
	const m0 = Math.ceil(MOTION_LO / df);
	const m1 = Math.floor(MOTION_HI / df);
	const h0 = Math.ceil(HISS_LO / df);
	const h1 = Math.min(NFFT / 2, Math.floor(HISS_HI / df));
	const mb = new Float64Array(m1 - m0 + 1);
	const hb = new Float64Array(h1 - h0 + 1);
	for (let f = 0; f < frames; f++) {
		const o = f * hop;
		for (let i = 0; i < NFFT; i++) {
			re[i] = x[o + i] * w[i];
			im[i] = 0;
		}
		fft(re, im);
		for (let k = m0; k <= m1; k++) mb[k - m0] = re[k] * re[k] + im[k] * im[k];
		for (let k = h0; k <= h1; k++) hb[k - h0] = re[k] * re[k] + im[k] * im[k];
		mb.sort();
		hb.sort();
		motion[f] = 10 * Math.log10(mb[Math.floor(MOTION_PCT * (mb.length - 1))] + 1e-20);
		hiss[f] = 10 * Math.log10(hb[hb.length >> 1] + 1e-20);
	}
	return { frames, motion, hiss };
}

const frameTime = (f: number, sr: number) => f * HOP_S + NFFT / 2 / sr;

// ---------------------------------------------------------------- segments

/** Motion segments: hysteresis on the smoothed motion level, short gaps closed, blips dropped. */
export function detectSegments(ft: Features, sr: number): { segments: MotionSegment[]; roomDb: number; motionDb: number } {
	const n = ft.frames;
	const sm = new Float32Array(n);
	for (let f = 0; f < n; f++) {
		let s = 0;
		let c = 0;
		for (let k = Math.max(0, f - 1); k <= Math.min(n - 1, f + 1); k++) {
			s += ft.motion[k];
			c++;
		}
		sm[f] = s / c;
	}
	const room = percentile(sm, 0.1);
	const loud = percentile(sm, 0.9);
	const span = Math.max(3, loud - room);
	const on = room + 0.4 * span;
	const off = room + 0.25 * span;
	// Moving = at or above `on`. A pause between moves can sit well above the room (the motor's hold hum),
	// so a dip below `on` lasting BRIDGE_S or longer ends the move; shorter dips are bridged.
	const mask = new Uint8Array(n);
	for (let f = 0; f < n; f++) mask[f] = sm[f] >= on ? 1 : 0;
	const bridgeF = Math.round(BRIDGE_S / HOP_S);
	for (let f = 0; f < n; ) {
		if (mask[f]) {
			f++;
			continue;
		}
		let g = f;
		while (g < n && !mask[g]) g++;
		if (f > 0 && g < n && g - f < bridgeF) for (let k = f; k < g; k++) mask[k] = 1;
		f = g;
	}
	// Widen each move by up to EDGE_S on both sides while still above `off` (slow rises and tails).
	const edgeF = Math.round(EDGE_S / HOP_S);
	const grown = mask.slice();
	for (let f = 1; f < n; f++) {
		if (mask[f] && !mask[f - 1]) for (let k = f - 1; k >= Math.max(0, f - edgeF) && sm[k] >= off; k--) grown[k] = 1;
		if (mask[f - 1] && !mask[f]) for (let k = f; k < Math.min(n, f + edgeF) && sm[k] >= off; k++) grown[k] = 1;
	}
	mask.set(grown);
	const closeF = Math.round(CLOSE_S / HOP_S);
	let runs: [number, number][] = [];
	for (let f = 0; f < n; ) {
		if (!mask[f]) {
			f++;
			continue;
		}
		let g = f;
		while (g < n && mask[g]) g++;
		runs.push([f, g]);
		f = g;
	}
	const merged: [number, number][] = [];
	for (const r of runs) {
		const last = merged[merged.length - 1];
		if (last && r[0] - last[1] <= closeF) last[1] = r[1];
		else merged.push([r[0], r[1]]);
	}
	runs = merged.filter(([a, b]) => (b - a) * HOP_S >= MIN_SEG_S);
	const segments = runs.map(([a, b]) => {
		const lv: number[] = [];
		for (let f = a; f < b; f++) lv.push(sm[f]);
		return { t0: r2(frameTime(a, sr)), t1: r2(frameTime(b, sr)), levelDb: r1(percentile(lv, 0.5) - room) };
	});
	const inSeg = new Uint8Array(n);
	for (const [a, b] of runs) for (let f = a; f < b; f++) inSeg[f] = 1;
	const moving: number[] = [];
	for (let f = 0; f < n; f++) if (inSeg[f]) moving.push(sm[f]);
	return { segments, roomDb: room, motionDb: moving.length ? percentile(moving, 0.5) : NaN };
}

// ---------------------------------------------------------------- expected groups

export interface ExpectedGroup {
	steps: number[];
	label: string;
	expectedS: number;
	expectedGapS: number;
	/** Per step in `steps`: expected real seconds (for placing steps inside the group). */
	stepS: number[];
	/** REPEAT parts: [stepIndex, k (1-based), of]. */
	repeat?: [number, number, number];
}

export interface PlanStepInfo {
	index: number;
	kind: string;
	label: string;
	short: string;
}

function kindOf(command: string): string {
	switch (command.toUpperCase()) {
		case 'START TEST':
			return 'start';
		case 'FINISH TEST':
			return 'finish';
		case 'MOVE MICRONS':
			return 'move';
		case 'SINUSOIDAL OSCILLATE':
			return 'oscillate';
		case 'DELAY':
			return 'delay';
		case 'REPEAT':
			return 'repeat';
	}
	return 'other';
}

/** Real seconds a non-REPEAT block takes (measured motor timing, see the header). */
export function realSeconds(b: Block, insideRepeat = false): number {
	const p = b.params ?? {};
	switch (kindOf(b.command)) {
		case 'move':
			return (Math.abs(+p.microns || 0) * (+p.step_delay_us || 0)) / 25000 / 1000;
		case 'oscillate':
			return (stepMs(b.command, p) / 1000) * OSC_FACTOR;
		case 'delay':
			return Math.max(0, (+p.delay_ms || 0) / 1000 - (insideRepeat ? REPEAT_PAUSE_SHORT_S : 0));
		default:
			return stepMs(b.command, p) / 1000;
	}
}

/** The BCODE as motion groups separated by waits. */
export function expectedGroups(code: Block[]): ExpectedGroup[] {
	const out: ExpectedGroup[] = [];
	let cur: ExpectedGroup | null = null;
	let gap = 0;
	const close = () => {
		if (cur) out.push(cur);
		cur = null;
	};
	code.forEach((b, i) => {
		const idx = i + 1;
		const kind = kindOf(b.command);
		if (kind === 'start' || kind === 'finish') {
			close();
			gap = 0;
			return;
		}
		if (kind === 'delay') {
			close();
			gap += realSeconds(b);
			return;
		}
		if (kind === 'repeat') {
			close();
			const n = +(b.count ?? 0) || 0;
			for (let k = 1; k <= n; k++) {
				let moveS = 0;
				let pauseAfter = 0;
				for (const x of b.code ?? []) {
					if (kindOf(x.command) === 'delay') pauseAfter += realSeconds(x, true);
					else moveS += realSeconds(x, true);
				}
				out.push({ steps: [idx], label: `Step ${idx} · ${k} Of ${n}`, expectedS: moveS, expectedGapS: gap, stepS: [moveS], repeat: [idx, k, n] });
				gap = pauseAfter;
			}
			return;
		}
		const s = realSeconds(b);
		if (!cur) {
			cur = { steps: [], label: '', expectedS: 0, expectedGapS: gap, stepS: [] };
			gap = 0;
		}
		const c = cur as ExpectedGroup;
		c.steps.push(idx);
		c.stepS.push(s);
		c.expectedS += s;
		c.label = c.steps.length === 1 ? `Step ${c.steps[0]}` : `Steps ${c.steps[0]}–${c.steps[c.steps.length - 1]}`;
	});
	close();
	return out;
}

// ---------------------------------------------------------------- matching

const MAX_MERGE = 10; // segments one group may span (an oscillation block can break up)
const MAX_INNER_GAP_S = 0.9; // a group never contains a pause this long (real pauses are ≥ 1 s)
const MAX_SKIP_GROUPS = 3;
const MAX_SKIP_SEGS = 4;
const UNMATCHED = 6;
const sq = (v: number) => v * v;

/** Match expected groups to segments in order (dynamic programming on lengths and the waits between). */
export function matchGroups(groups: ExpectedGroup[], segs: MotionSegment[], hiss: HissSpan[] = []): ([number, number] | null)[] {
	const m = groups.length;
	const n = segs.length;
	const result: ([number, number] | null)[] = groups.map(() => null);
	if (!m || !n) return result;
	const durCost = (g: ExpectedGroup, d: number) => Math.min(5, sq((d - g.expectedS) / (0.2 + 0.1 * g.expectedS)));
	const skipSeg = (k: number) => 0.6 + Math.min(3, segs[k].t1 - segs[k].t0);
	const hissCover = (t0: number, t1: number) => {
		let c = 0;
		for (const h of hiss) c += Math.max(0, Math.min(t1, h.t1) - Math.max(t0, h.t0));
		return c;
	};
	// best[j][s]: cost when group j is the last matched one and it ends at segment s.
	const best: Float64Array[] = groups.map(() => new Float64Array(n).fill(Infinity));
	const from: { L: number; p: number; a: number }[][] = groups.map(() => new Array(n));
	for (let j = 0; j < m; j++) {
		const g = groups[j];
		for (let s = 0; s < n; s++) {
			for (let a = s; a >= Math.max(0, s - MAX_MERGE + 1); a--) {
				if (a < s && segs[a + 1].t0 - segs[a].t1 > MAX_INNER_GAP_S) break;
				const d = segs[s].t1 - segs[a].t0;
				const dc = durCost(g, d) + 0.25 * (s - a);
				// First matched group: earlier groups unmatched, earlier segments are pre-roll.
				{
					const c = UNMATCHED * j + 0.15 * a + dc;
					if (c < best[j][s]) {
						best[j][s] = c;
						from[j][s] = { L: -1, p: -1, a };
					}
				}
				let skip = 0;
				for (let p = a - 1; p >= Math.max(0, a - 1 - MAX_SKIP_SEGS); p--) {
					if (p < a - 1) skip += skipSeg(p + 1);
					const gap = segs[a].t0 - segs[p].t1;
					// Groups that fell under room hiss could not be heard: skipping them is cheap and may be many.
					const hissy = gap > 0 && hissCover(segs[p].t1, segs[a].t0) >= 0.5 * gap;
					const maxSkip = hissy ? MAX_SKIP_UNDER_HISS : MAX_SKIP_GROUPS;
					const perSkip = hissy ? UNMATCHED_UNDER_HISS : UNMATCHED;
					let expGap = g.expectedGapS;
					for (let L = j - 1; L >= Math.max(0, j - 1 - maxSkip); L--) {
						if (L < j - 1) expGap += groups[L + 1].expectedS + groups[L + 1].expectedGapS;
						if (!Number.isFinite(best[L][p])) continue;
						const skipped = j - L - 1;
						const sigma = 0.15 + 0.03 * expGap + (hissy ? 0.05 : 0.3) * skipped;
						const c = best[L][p] + perSkip * skipped + skip + Math.min(8, sq((gap - expGap) / sigma)) + dc;
						if (c < best[j][s]) {
							best[j][s] = c;
							from[j][s] = { L, p, a };
						}
					}
				}
			}
		}
	}
	let bj = -1;
	let bs = -1;
	let bc = Infinity;
	for (let j = 0; j < m; j++)
		for (let s = 0; s < n; s++) {
			const c = best[j][s] + UNMATCHED * (m - 1 - j) + 0.15 * (n - 1 - s);
			if (c < bc) {
				bc = c;
				bj = j;
				bs = s;
			}
		}
	while (bj >= 0) {
		const f = from[bj][bs];
		result[bj] = [f.a, bs];
		bj = f.L;
		bs = f.p;
	}
	return result;
}

// ---------------------------------------------------------------- steps

function placeSteps(code: Block[], plan: PlanStepInfo[], groups: ExpectedGroup[], placed: MotionGroup[], durationS: number): MotionStep[] {
	const out = new Map<number, MotionStep>();
	const info = new Map(plan.map((p) => [p.index, p]));
	const mk = (index: number, t0: number, t1: number, measured: boolean) => {
		const p = info.get(index);
		out.set(index, { index, kind: p?.kind ?? kindOf(code[index - 1]?.command ?? ''), label: p?.label ?? '', short: p?.short ?? '', t0: r2(Math.max(0, t0)), t1: r2(Math.min(durationS, Math.max(t0, t1))), measured });
	};
	// Unmatched groups: placed from the nearest matched neighbour with expected timing.
	const times: { t0: number; t1: number; measured: boolean }[] = placed.map((g) => ({ t0: g.t0 ?? NaN, t1: g.t1 ?? NaN, measured: g.matched }));
	for (let j = 0; j < times.length; j++) {
		if (Number.isFinite(times[j].t0)) continue;
		let k = j - 1;
		while (k >= 0 && !Number.isFinite(times[k].t0)) k--;
		if (k >= 0) {
			let t = times[k].t1;
			for (let q = k + 1; q <= j; q++) t += groups[q].expectedGapS + (q < j ? groups[q].expectedS : 0);
			times[j] = { t0: t, t1: t + groups[j].expectedS, measured: false };
		}
	}
	for (let j = times.length - 1; j >= 0; j--) {
		if (Number.isFinite(times[j].t0)) continue;
		const k = j + 1;
		if (k < times.length && Number.isFinite(times[k].t0)) {
			const t1 = times[k].t0 - groups[k].expectedGapS;
			times[j] = { t0: t1 - groups[j].expectedS, t1, measured: false };
		}
	}
	// Motion steps inside groups.
	const repeatSpan = new Map<number, { t0: number; t1: number; first: boolean; last: boolean; pause: number }>();
	groups.forEach((g, j) => {
		const tm = times[j];
		if (!Number.isFinite(tm.t0)) return;
		if (g.repeat) {
			const [idx, k, of] = g.repeat;
			const r = repeatSpan.get(idx) ?? { t0: tm.t0, t1: tm.t1, first: k === 1 && tm.measured, last: false, pause: 0 };
			if (k === of) {
				r.t1 = tm.t1;
				r.last = tm.measured;
				r.pause = j + 1 < groups.length ? groups[j + 1].expectedGapS : 0;
			}
			repeatSpan.set(idx, r);
			return;
		}
		if (g.steps.length === 1) {
			mk(g.steps[0], tm.t0, tm.t1, tm.measured);
			return;
		}
		let t = tm.t0;
		g.steps.forEach((idx, q) => {
			const last = q === g.steps.length - 1;
			const t1 = last ? tm.t1 : Math.min(tm.t1, t + g.stepS[q]);
			mk(idx, t, t1, false);
			t = t1;
		});
	});
	for (const [idx, r] of repeatSpan) {
		// The REPEAT ends after its last pause; that pause belongs to the repeat, the wait after it to the next step.
		const innerPause = groups.find((g) => g.repeat?.[0] === idx && g.repeat[1] === 2)?.expectedGapS ?? 0;
		mk(idx, r.t0, r.t1 + innerPause, r.first && r.last);
	}
	// Waits and Start/Finish fill the space between their neighbours.
	const n = code.length;
	for (let i = 1; i <= n; i++) {
		if (out.has(i)) continue;
		const kind = kindOf(code[i - 1].command);
		let prev: MotionStep | undefined;
		for (let k = i - 1; k >= 1 && !prev; k--) prev = out.get(k);
		let next: MotionStep | undefined;
		for (let k = i + 1; k <= n && !next; k++) {
			const c = out.get(k);
			if (c) next = c;
		}
		if (kind === 'start') {
			if (next) mk(i, next.t0 - stepMs(code[i - 1].command) / 1000, next.t0, false);
			continue;
		}
		if (kind === 'finish') {
			if (prev) mk(i, prev.t1, prev.t1 + stepMs(code[i - 1].command) / 1000, false);
			continue;
		}
		if (prev && next) mk(i, prev.t1, next.t0, prev.measured && next.measured);
		else if (prev) mk(i, prev.t1, prev.t1 + realSeconds(code[i - 1]), false);
		else if (next) mk(i, next.t0 - realSeconds(code[i - 1]), next.t0, false);
	}
	return [...out.values()].sort((a, b) => a.index - b.index);
}

// ---------------------------------------------------------------- hold hum, hiss, check

/** Hum at the 150 Hz multiples while the motor holds still between two segments. */
export function holdHum(x: Float32Array, sr: number, segments: MotionSegment[], window: { startS: number; endS: number } | null): HoldHum[] {
	if (!window) return [];
	const out: Omit<HoldHum, 'relDb'>[] = [];
	for (let k = 0; k + 1 < segments.length; k++) {
		const t0 = segments[k].t1 + HOLD_EDGE_S;
		const t1 = segments[k + 1].t0 - HOLD_EDGE_S;
		if (t1 - t0 < MIN_HOLD_S || t0 < window.startS || t1 > window.endS) continue;
		const a = Math.floor(t0 * sr);
		const b = Math.min(x.length, Math.floor(t1 * sr));
		const len = b - a;
		const w = hann(len);
		let ws = 0;
		for (let i = 0; i < len; i++) ws += w[i];
		const harmonicsDb = HUM_HZ.map((hz) => {
			let re = 0;
			let im = 0;
			const dw = (2 * Math.PI * hz) / sr;
			for (let i = 0; i < len; i++) {
				const v = x[a + i] * w[i];
				re += v * Math.cos(dw * i);
				im -= v * Math.sin(dw * i);
			}
			return r1(20 * Math.log10((2 * Math.hypot(re, im)) / ws + 1e-9));
		});
		const levelDb = r1(10 * Math.log10(harmonicsDb.reduce((s, h) => s + 10 ** (h / 10), 0)));
		out.push({ t0: r2(t0), t1: r2(t1), levelDb, harmonicsDb });
	}
	const mean = out.length ? out.reduce((s, h) => s + h.levelDb, 0) / out.length : 0;
	return out.map((h) => ({ ...h, relDb: r1(h.levelDb - mean) }));
}

/** Room hiss: the 3.5–12 kHz level, read only while nothing moves, raised ≥ 8 dB for ≥ 8 s. */
export function detectHiss(x: Float32Array, ft: Features, sr: number): HissSpan[] {
	// The appliance hiss lifts the 3.5–12 kHz band a steady ~10 dB for ~20 s, motion or not, and leaks into
	// the motion band. Motion lifts this band only in bursts, so a low percentile over ±1 s ignores it.
	const n = ft.frames;
	if (n < 100) return [];
	const base = percentile(ft.hiss, 0.2);
	const half = Math.round(1 / HOP_S);
	const lvl = new Float32Array(n);
	const win: number[] = [];
	for (let f = 0; f < n; f++) {
		win.length = 0;
		for (let k = Math.max(0, f - half); k <= Math.min(n - 1, f + half); k++) win.push(ft.hiss[k]);
		win.sort((x, y) => x - y);
		lvl[f] = win[Math.floor(HISS_PCT * (win.length - 1))];
	}
	const spans: HissSpan[] = [];
	for (let f = 0; f < n; ) {
		if (lvl[f] < base + HISS_RISE_DB) {
			f++;
			continue;
		}
		let g = f;
		while (g < n && lvl[g] >= base + HISS_RISE_DB) g++;
		if ((g - f) * HOP_S >= HISS_MIN_S) {
			const v: number[] = [];
			for (let k = f; k < g; k++) v.push(lvl[k]);
			spans.push({ t0: r1(frameTime(f, sr)), t1: r1(frameTime(g, sr)), riseDb: r1(percentile(v, 0.5) - base) });
		}
		f = g;
	}
	if (!spans.length) return spans;
	// Long loud oscillations also lift this band. Tell them apart by shape, against the quietest moments:
	// the motor rises most at 250–1000 Hz; the room hiss rises most at 1–2.5 kHz, a whine most at 9–12 kHz.
	const quietT: number[] = [];
	for (let f = 0; f < n; f += 5) {
		const t = frameTime(f, sr);
		if (ft.hiss[f] <= base + 1 && !spans.some((h) => t > h.t0 - 1 && t < h.t1 + 1)) quietT.push(t);
	}
	if (quietT.length < 8) return spans;
	const ref = bandProfile(x, sr, quietT.filter((_, i) => i % Math.ceil(quietT.length / 80) === 0));
	return spans.filter((h) => {
		const ts: number[] = [];
		for (let t = h.t0 + 1; t < h.t1 - 1; t += 0.25) ts.push(t);
		if (ts.length < 8) return false;
		const p = bandProfile(x, sr, ts);
		const low = p[0] - ref[0];
		return p[1] - ref[1] - low >= HISS_SHAPE_DB || p[2] - ref[2] - low >= WHINE_SHAPE_DB;
	});
}

const SHAPE_BANDS: [number, number][] = [
	[250, 1000],
	[1000, 2500],
	[9000, 12000]
];

/** Median level (dB) of each SHAPE_BANDS band over FFT frames centred at the given times. */
function bandProfile(x: Float32Array, sr: number, times: number[]): number[] {
	const w = hann(NFFT);
	const re = new Float64Array(NFFT);
	const im = new Float64Array(NFFT);
	const df = sr / NFFT;
	const acc = SHAPE_BANDS.map(() => [] as number[]);
	for (const t of times) {
		const o = Math.round(t * sr) - NFFT / 2;
		if (o < 0 || o + NFFT > x.length) continue;
		for (let i = 0; i < NFFT; i++) {
			re[i] = x[o + i] * w[i];
			im[i] = 0;
		}
		fft(re, im);
		SHAPE_BANDS.forEach(([a, b], k) => {
			const v: number[] = [];
			for (let j = Math.ceil(a / df); j <= Math.min(NFFT / 2, Math.floor(b / df)); j++) v.push(re[j] * re[j] + im[j] * im[j]);
			acc[k].push(10 * Math.log10(percentile(v, 0.5) + 1e-20));
		});
	}
	return acc.map((a) => percentile(a, 0.5));
}

// ---------------------------------------------------------------- entry point

/**
 * The whole motion analysis of one recording. `code` is the SONIC assay's BCODE.code;
 * `plan` gives each step's label (from timeline.ts) so the pages show the same names.
 */
/** Where each unmatched group should have been, from its matched neighbours and the expected timing:
 *  before the recording started, after it ended, or under room hiss. Left null when it should have been heard. */
function markUnheard(groups: MotionGroup[], hiss: HissSpan[], durationS: number): void {
	const est: (number | null)[] = groups.map((g) => (g.matched ? g.t0 : null));
	// Forward from the last matched group, then backward for the groups before the first match.
	let last: number | null = null;
	for (let j = 0; j < groups.length; j++) {
		if (groups[j].matched) last = j;
		else if (last !== null && est[j] === null) {
			const p = est[j - 1];
			if (p !== null) est[j] = p + groups[j - 1].expectedS + groups[j].expectedGapS;
		}
	}
	for (let j = groups.length - 2; j >= 0; j--) if (est[j] === null && est[j + 1] !== null) est[j] = est[j + 1]! - groups[j + 1].expectedGapS - groups[j].expectedS;
	for (let j = 0; j < groups.length; j++) {
		const g = groups[j];
		if (g.matched || est[j] === null) continue;
		const t0 = est[j]!;
		const t1 = t0 + g.expectedS;
		if (t1 <= 0.5) g.unheard = 'Before Recording';
		else if (t0 >= durationS - 0.5) g.unheard = 'After Recording';
		else if (hiss.some((h) => t1 > h.t0 - 2 && t0 < h.t1 + 2)) g.unheard = 'Room Hiss';
	}
}

export function analyzeMotion(x: Float32Array, sr: number, code: Block[], plan: PlanStepInfo[]): MotionAnalysis {
	const durationS = x.length / sr;
	let peak = 0;
	let clipped = 0;
	for (let i = 0; i < x.length; i++) {
		const v = Math.abs(x[i]);
		if (v > peak) peak = v;
		if (v >= 0.999) clipped++;
	}
	const ft = motionFeatures(x, sr);
	const hiss = detectHiss(x, ft, sr);
	const found = detectSegments(ft, sr);
	const { roomDb, motionDb } = found;
	// Motion found under (or right next to) room hiss is the hiss, not the motor.
	const segments = found.segments.filter((sg) => !hiss.some((h) => sg.t1 > h.t0 - HISS_PAD_S && sg.t0 < h.t1 + HISS_PAD_S));
	const exp = expectedGroups(code);
	const match = matchGroups(exp, segments, hiss);
	const groups: MotionGroup[] = exp.map((g, j) => {
		const m = match[j];
		const t0 = m ? segments[m[0]].t0 : null;
		const t1 = m ? segments[m[1]].t1 : null;
		return { id: j + 1, steps: g.steps, label: g.label, t0, t1, durationS: m ? r2(t1! - t0!) : null, expectedS: r2(g.expectedS), gapBeforeS: null, expectedGapS: r2(g.expectedGapS), matched: !!m, unheard: null };
	});
	for (let j = 1; j < groups.length; j++) {
		const g = groups[j];
		const p = groups[j - 1];
		if (g.matched && p.matched) g.gapBeforeS = r2(g.t0! - p.t1!);
	}
	markUnheard(groups, hiss, durationS);
	const matchedN = groups.filter((g) => g.matched).length;
	const heardOf = groups.filter((g) => g.matched || !g.unheard).length;
	const firstG = groups.find((g) => g.matched);
	const lastG = [...groups].reverse().find((g) => g.matched);
	const window = firstG && lastG ? { startS: firstG.t0!, endS: lastG.t1! } : null;
	const inWindow = window ? segments.filter((s) => s.t1 > window.startS - 0.01 && s.t0 < window.endS + 0.01) : [];
	const steps = matchedN ? placeSteps(code, plan, exp, groups, durationS) : [];
	const hum = holdHum(x, sr, inWindow, window);
	const problems: RecordingProblem[] = [];
	const over = motionDb - roomDb;
	if (!segments.length || !matchedN) problems.push('No Motion Found');
	if (clipped > 0) problems.push('Clipping');
	if (segments.length && over < 6) problems.push('Motion Barely Above Room');
	if (hiss.length) problems.push('Room Hiss');
	if (matchedN && matchedN < 0.8 * heardOf) problems.push('Steps Not Matched');
	return {
		version: MOTION_VERSION,
		at: new Date().toISOString(),
		check: {
			peakDbfs: r1(20 * Math.log10(peak + 1e-12)),
			clippedSamples: clipped,
			roomDb: r1(roomDb),
			motionDb: r1(motionDb),
			motionOverRoomDb: r1(over),
			hiss,
			problems
		},
		window,
		segments: inWindow,
		groups,
		steps,
		holdHum: hum,
		matched: { groups: matchedN, of: heardOf }
	};
}

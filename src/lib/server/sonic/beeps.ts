/**
 * SPU buzzer beeps in a recording (2026-12-15). The buzzer is 600 Hz with harmonics
 * (1200 … 4200 Hz; firmware constant since v72), and units differ in which harmonic is
 * strongest. The start beep marks the start of the run (cartridge inserted, or BIMS
 * start), so it anchors the step placement in time. Its loudness is NOT a level
 * reference: it varies up to ~29 dB between beeps of one recording.
 *
 * Per 50 ms hop, a ~85 ms FFT: for each harmonic, mean power within 25 Hz of it over
 * mean power 60–150 Hz either side (dB); the score is the mean of the best four.
 * Broadband motion scores near 0, the buzzer 25–35.
 */
import { fft, hann } from './fft';

export const BUZZER_HZ = 600;
const HARMONICS = 7;
const NFFT = 4096;
const HOP_S = 0.05;
const ON_DB = 12;
const MERGE_GAP_S = 0.3;
const MIN_S = 0.25;

export interface Beep {
	/** Start, s from the beginning of the recording. */
	t: number;
	/** Length, s. */
	d: number;
}

/** Buzzer score per hop (dB). */
export function buzzerScore(x: Float32Array, sr: number): { hopS: number; score: Float32Array } {
	const hop = Math.round(sr * HOP_S);
	const frames = x.length >= NFFT ? Math.floor((x.length - NFFT) / hop) + 1 : 0;
	const score = new Float32Array(frames);
	const win = hann(NFFT);
	const df = sr / NFFT;
	const bins = (lo: number, hi: number) => {
		const a = Math.max(1, Math.ceil(lo / df));
		const b = Math.min(NFFT / 2 - 1, Math.floor(hi / df));
		return [a, b] as const;
	};
	const on: (readonly [number, number])[] = [];
	const off: (readonly [number, number])[][] = [];
	for (let h = 1; h <= HARMONICS; h++) {
		const f = BUZZER_HZ * h;
		on.push(bins(f - 25, f + 25));
		off.push([bins(f - 150, f - 60), bins(f + 60, f + 150)]);
	}
	const re = new Float64Array(NFFT);
	const im = new Float64Array(NFFT);
	const p = new Float64Array(NFFT / 2);
	const meanOf = (a: number, b: number) => {
		let s = 0;
		for (let k = a; k <= b; k++) s += p[k];
		return s / Math.max(1, b - a + 1);
	};
	const r = new Array<number>(HARMONICS);
	for (let f = 0; f < frames; f++) {
		const o = f * hop;
		for (let i = 0; i < NFFT; i++) {
			re[i] = x[o + i] * win[i];
			im[i] = 0;
		}
		fft(re, im);
		for (let k = 0; k < NFFT / 2; k++) p[k] = re[k] * re[k] + im[k] * im[k] + 1e-20;
		for (let h = 0; h < HARMONICS; h++) {
			const [a, b] = on[h];
			const [[c, d], [e, g]] = off[h];
			const offMean = (meanOf(c, d) * (d - c + 1) + meanOf(e, g) * (g - e + 1)) / (d - c + 1 + g - e + 1);
			r[h] = 10 * Math.log10(meanOf(a, b) / offMean);
		}
		r.sort((u, v) => v - u);
		score[f] = (r[0] + r[1] + r[2] + r[3]) / 4;
	}
	return { hopS: hop / sr, score };
}

/** Beeps: runs of buzzer score above ON_DB, gaps < 0.3 s merged, ≥ 0.25 s long. Times are window-centred. */
export function detectBeeps(x: Float32Array, sr: number): Beep[] {
	const { hopS, score } = buzzerScore(x, sr);
	const centre = NFFT / sr / 2 - hopS / 2; // a hop's FFT window is centred NFFT/2 samples in
	const runs: [number, number][] = [];
	for (let i = 0; i < score.length; ) {
		if (score[i] > ON_DB) {
			let j = i;
			while (j < score.length && score[j] > ON_DB) j++;
			runs.push([i * hopS + centre, (j - i) * hopS]);
			i = j;
		} else i++;
	}
	const merged: [number, number][] = [];
	for (const [a, d] of runs) {
		const last = merged[merged.length - 1];
		if (last && a - (last[0] + last[1]) < MERGE_GAP_S) last[1] = a + d - last[0];
		else merged.push([a, d]);
	}
	return merged.filter(([, d]) => d >= MIN_S).map(([t, d]) => ({ t: Math.round(t * 100) / 100, d: Math.round(d * 100) / 100 }));
}

/**
 * The start beep of a run inside a test window: the first beep ≥ 0.7 s that starts
 * between 10 s before the window and 60 s into it. Null when none (old recordings
 * analysed before beeps were stored, or a recording started after the beep).
 */
export function startBeep(beeps: Beep[] | null | undefined, startS: number): Beep | null {
	return (beeps ?? []).find((b) => b.d >= 0.7 && b.t >= startS - 10 && b.t <= startS + 60) ?? null;
}

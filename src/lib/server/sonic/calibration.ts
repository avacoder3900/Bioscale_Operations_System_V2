/**
 * Microphone calibration for Sonic recordings (2026-12-15).
 *
 * A calibration file lists the microphone's deviation from flat as [Hz, dB]
 * rows (Dayton format: an optional `*1000Hz<TAB>-36.0` sensitivity line, then
 * `Hz<TAB>dB`). The recording is corrected once, right after decoding, by a
 * zero-phase FIR whose gain is the opposite of that curve. Every later step
 * (envelope, bands, spectrum, spectrogram, events, anomalies) then sees the
 * corrected sound. The FIR is linear phase and its delay is removed, so times
 * do not move.
 */
import { createHash } from 'node:crypto';
import { fft } from './fft';

export interface CalibrationCurve {
	refHz: number | null;
	sensitivityDb: number | null;
	points: [number, number][];
}

export function sha256(text: string): string {
	return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Parse a calibration file. Throws when it has too few usable rows. */
export function parseCalibrationFile(text: string): CalibrationCurve {
	let refHz: number | null = null;
	let sensitivityDb: number | null = null;
	const points: [number, number][] = [];
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trim();
		if (!line) continue;
		const head = /^\*\s*([\d.]+)\s*Hz\s+(-?[\d.]+)/i.exec(line);
		if (head) {
			refHz = Number(head[1]);
			sensitivityDb = Number(head[2]);
			continue;
		}
		const m = /^(-?[\d.]+(?:e-?\d+)?)[\s,;]+(-?[\d.]+(?:e-?\d+)?)/i.exec(line);
		if (!m) continue;
		const hz = Number(m[1]);
		const dB = Number(m[2]);
		if (Number.isFinite(hz) && Number.isFinite(dB) && hz > 0) points.push([hz, dB]);
	}
	points.sort((a, b) => a[0] - b[0]);
	if (points.length < 10) throw new Error(`calibration file has ${points.length} usable rows; expected the Hz / dB table`);
	return { refHz, sensitivityDb, points };
}

/** The microphone's deviation at `hz` (log-frequency interpolation, ends held). */
export function curveDbAt(points: [number, number][], hz: number): number {
	if (hz <= points[0][0]) return points[0][1];
	const last = points[points.length - 1];
	if (hz >= last[0]) return last[1];
	let lo = 0;
	let hi = points.length - 1;
	while (hi - lo > 1) {
		const mid = (lo + hi) >> 1;
		if (points[mid][0] <= hz) lo = mid;
		else hi = mid;
	}
	const [f0, d0] = points[lo];
	const [f1, d1] = points[hi];
	const u = Math.log(hz / f0) / Math.log(f1 / f0);
	return d0 + u * (d1 - d0);
}

/** Zero-phase correction FIR (length `taps`, centred at taps/2), Hann-windowed. */
export function correctionFir(points: [number, number][], sampleRate: number, taps = 4096): Float64Array {
	const n = taps;
	const re = new Float64Array(n);
	const im = new Float64Array(n);
	for (let k = 0; k <= n / 2; k++) {
		const hz = Math.max((k * sampleRate) / n, points[0][0]);
		const g = 10 ** (-curveDbAt(points, hz) / 20);
		re[k] = g;
		if (k > 0 && k < n / 2) re[n - k] = g;
	}
	// Inverse FFT through the forward one: ifft(x) = conj(fft(conj(x))) / n (x is real here).
	fft(re, im);
	const h = new Float64Array(n);
	for (let i = 0; i < n; i++) {
		const v = re[(i + n / 2) % n] / n; // centre the impulse
		const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
		h[i] = v * w;
	}
	return h;
}

/** Filter `x` with the correction FIR (FFT overlap-add); same length, delay removed. */
export function applyCalibration(x: Float32Array, points: [number, number][], sampleRate: number): Float32Array {
	const taps = 4096;
	const h = correctionFir(points, sampleRate, taps);
	const delay = taps / 2;
	const m = 16384;
	const block = m - taps + 1;
	const hRe = new Float64Array(m);
	const hIm = new Float64Array(m);
	hRe.set(h);
	fft(hRe, hIm);
	const total = x.length + taps - 1;
	const acc = new Float64Array(total);
	const re = new Float64Array(m);
	const im = new Float64Array(m);
	for (let start = 0; start < x.length; start += block) {
		re.fill(0);
		im.fill(0);
		const end = Math.min(start + block, x.length);
		for (let i = start; i < end; i++) re[i - start] = x[i];
		fft(re, im);
		for (let k = 0; k < m; k++) {
			const a = re[k];
			const b = im[k];
			// Multiply by H, then conjugate for the inverse-by-forward trick.
			re[k] = a * hRe[k] - b * hIm[k];
			im[k] = -(a * hIm[k] + b * hRe[k]);
		}
		fft(re, im);
		const len = Math.min(m, total - start);
		for (let i = 0; i < len; i++) acc[start + i] += re[i] / m;
	}
	const out = new Float32Array(x.length);
	for (let i = 0; i < x.length; i++) out[i] = acc[i + delay];
	return out;
}

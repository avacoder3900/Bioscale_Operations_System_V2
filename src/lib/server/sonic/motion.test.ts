import { describe, expect, it } from 'vitest';
import { detectHiss, detectSegments, motionFeatures } from './motion';

const SR = 24000;

/** Deterministic pseudo-random numbers so the tests never flake. */
function rng(seed: number) {
	let s = seed >>> 0;
	return () => {
		s = (s * 1664525 + 1013904223) >>> 0;
		return s / 4294967296;
	};
}

/** Band noise as a sum of random-phase sines between lo and hi Hz, at amplitude amp, over [t0, t1) s. */
function addBand(x: Float32Array, lo: number, hi: number, amp: number, t0: number, t1: number, seed: number) {
	const r = rng(seed);
	const n = 60;
	const a = amp / Math.sqrt(n / 2);
	for (let k = 0; k < n; k++) {
		const f = lo + (hi - lo) * r();
		const ph = 2 * Math.PI * r();
		const w = (2 * Math.PI * f) / SR;
		for (let i = Math.floor(t0 * SR); i < Math.min(x.length, Math.floor(t1 * SR)); i++) x[i] += a * Math.sin(w * i + ph);
	}
}

function addTone(x: Float32Array, hz: number, amp: number, t0: number, t1: number) {
	const w = (2 * Math.PI * hz) / SR;
	for (let i = Math.floor(t0 * SR); i < Math.min(x.length, Math.floor(t1 * SR)); i++) x[i] += amp * Math.sin(w * i);
}

function room(seconds: number, seed = 1) {
	const x = new Float32Array(Math.round(seconds * SR));
	addBand(x, 100, 11000, 0.001, 0, seconds, seed);
	return x;
}

describe('detectSegments', { timeout: 60000 }, () => {
	it('splits repeated short moves even when the holding hum fills the pauses', () => {
		const x = room(16);
		const starts: number[] = [];
		for (let t = 2; t < 14; t += 1.25) {
			starts.push(t);
			addBand(x, 250, 2500, 0.05, t, t + 0.25, Math.round(t * 100));
		}
		// Holding hum between moves: 150 Hz multiples, loud, but only a few lines.
		for (const h of [150, 300, 450, 600, 750]) addTone(x, h, 0.02, 2.1, 13.4); // starts and ends inside a move, as the real hold does
		const { segments } = detectSegments(motionFeatures(x, SR), SR);
		expect(segments.length).toBe(starts.length);
		segments.forEach((s, i) => expect(Math.abs(s.t0 - starts[i])).toBeLessThan(0.15));
	});
});

describe('detectHiss', { timeout: 60000 }, () => {
	it('finds the room hiss (strongest at 1–2.5 kHz)', () => {
		const x = room(60, 2);
		addBand(x, 1000, 11000, 0.02, 20, 40, 3);
		const hiss = detectHiss(x, motionFeatures(x, SR), SR);
		expect(hiss.length).toBe(1);
		expect(Math.abs(hiss[0].t0 - 20)).toBeLessThan(1.5);
		expect(Math.abs(hiss[0].t1 - 40)).toBeLessThan(1.5);
	});

	it('does not call a long loud oscillation hiss (strongest at 250–1000 Hz)', () => {
		const x = room(60, 4);
		addBand(x, 250, 1000, 0.2, 20, 40, 5);
		addBand(x, 1000, 11000, 0.01, 20, 40, 6);
		expect(detectHiss(x, motionFeatures(x, SR), SR)).toEqual([]);
	});

	it('ignores a rise shorter than 8 s', () => {
		const x = room(60, 7);
		addBand(x, 1000, 11000, 0.02, 20, 25, 8);
		expect(detectHiss(x, motionFeatures(x, SR), SR)).toEqual([]);
	});
});

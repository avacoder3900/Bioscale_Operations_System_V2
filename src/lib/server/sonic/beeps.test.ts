import { describe, expect, it } from 'vitest';
import { detectBeeps, startBeep } from './beeps';

const SR = 48000;

/** Noise (motion-like) with an optional buzzer tone (600 Hz + harmonics) over [a, b). */
function signal(totalS: number, tones: [number, number][], seed = 1): Float32Array {
	const x = new Float32Array(totalS * SR);
	let s = seed;
	const rnd = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;
	for (let i = 0; i < x.length; i++) x[i] = 0.02 * rnd();
	for (const [a, b] of tones)
		for (let i = Math.round(a * SR); i < Math.round(b * SR); i++)
			for (let h = 1; h <= 7; h++) x[i] += (0.05 / h) * Math.sin((2 * Math.PI * 600 * h * i) / SR);
	return x;
}

describe('detectBeeps', () => {
	it('finds a 1 s buzzer tone in noise to within 0.1 s', () => {
		const b = detectBeeps(signal(10, [[3, 4]]), SR);
		expect(b).toHaveLength(1);
		expect(Math.abs(b[0].t - 3)).toBeLessThan(0.1);
		expect(Math.abs(b[0].d - 1)).toBeLessThan(0.15);
	});
	it('finds nothing in noise alone', () => {
		expect(detectBeeps(signal(10, []), SR)).toHaveLength(0);
	});
	it('ignores a pure 1 kHz tone (not the buzzer)', () => {
		const x = signal(6, []);
		for (let i = 2 * SR; i < 3 * SR; i++) x[i] += 0.05 * Math.sin((2 * Math.PI * 1000 * i) / SR);
		expect(detectBeeps(x, SR)).toHaveLength(0);
	});
	it('finds a start and an end beep', () => {
		const b = detectBeeps(signal(20, [[2, 3], [15, 16]]), SR);
		expect(b.map((x) => Math.round(x.t))).toEqual([2, 15]);
	});
});

describe('startBeep', () => {
	it('takes the first long beep near the window start', () => {
		expect(startBeep([{ t: 1, d: 0.3 }, { t: 18.5, d: 1 }, { t: 266, d: 1 }], 16.5)?.t).toBe(18.5);
	});
	it('none when no beep is near the start', () => {
		expect(startBeep([{ t: 266, d: 1 }], 16.5)).toBeNull();
	});
});

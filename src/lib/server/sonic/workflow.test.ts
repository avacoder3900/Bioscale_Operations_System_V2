import { describe, expect, it } from 'vitest';
import { buildTimeline, planSteps } from './timeline';
import { computeSpectrogram, decodeSpectrogram, encodeSpectrogram } from './spectrogram';
import { SR } from './constants';

// A small SONIC-like plan: start, moves, waits, a 6× repeat and an oscillation.
const CODE = [
	{ command: 'Start Test', params: {} },
	{ command: 'Move Microns', params: { microns: -1750, step_delay_us: 20000 } }, // 2.8 s
	{ command: 'Delay', params: { delay_ms: 3000 } },
	{ command: 'Repeat', count: 6, params: {}, code: [
		{ command: 'Move Microns', params: { microns: 300, step_delay_us: 20000 } }, // 0.48 s
		{ command: 'Delay', params: { delay_ms: 1500 } }
	] },
	{ command: 'Delay', params: { delay_ms: 4000 } },
	{ command: 'Sinusoidal Oscillate', params: { microns: 3500, peak_delay_us: 350, shape_pct: 50, cycles: 60 } },
	{ command: 'Delay', params: { delay_ms: 3000 } },
	{ command: 'Move Microns', params: { microns: 2950, step_delay_us: 20000 } },
	{ command: 'Finish Test', params: {} }
];

describe('SONIC timeline', () => {
	const tl = buildTimeline(CODE as any);
	it('times every step with the firmware model and keeps its 1-based order', () => {
		expect(tl.steps.map((s) => s.index)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
		expect(tl.steps[0].t1).toBeCloseTo(9, 3); // Start Test
		expect(tl.steps[1].t1 - tl.steps[1].t0).toBeCloseTo(2.8, 3);
		const rep = tl.steps[3];
		expect(rep.kind).toBe('repeat');
		expect(rep.parts).toHaveLength(6);
		expect(rep.t1 - rep.t0).toBeCloseTo(6 * (0.48 + 1.5), 2);
	});
	it('slices an oscillation into parts of at least ~1 s', () => {
		const osc = tl.steps[5];
		const dur = osc.t1 - osc.t0;
		expect(osc.parts.length).toBe(Math.min(60, Math.floor(dur)));
		for (const p of osc.parts) expect(p.t1 - p.t0).toBeGreaterThanOrEqual(0.999);
	});
	it('marks the loud steps (oscillations, moves of 1 mm or more) and names them short', () => {
		const plan = planSteps(tl);
		expect(plan.filter((p) => p.landmark).map((p) => p.index)).toEqual([2, 6, 8]);
		expect(plan[5].short).toBe('Osc');
	});
});

describe('SONIC spectrogram', () => {
	it('puts a 1 kHz tone in the band that contains 1 kHz and survives byte encoding', () => {
		const x = new Float32Array(SR * 2);
		for (let i = 0; i < x.length; i++) x[i] = 0.5 * Math.sin((2 * Math.PI * 1000 * i) / SR);
		const s = computeSpectrogram(x);
		const mid = Math.floor(s.frames / 2);
		let best = 0;
		for (let b = 1; b < s.bands; b++) if (s.db[mid * s.bands + b] > s.db[mid * s.bands + best]) best = b;
		const lo = 50 * (16000 / 50) ** (best / 64);
		const hi = 50 * (16000 / 50) ** ((best + 1) / 64);
		expect(lo).toBeLessThanOrEqual(1000);
		expect(hi).toBeGreaterThanOrEqual(1000);
		const back = decodeSpectrogram(encodeSpectrogram(s), s);
		expect(Math.abs(back.db[mid * s.bands + best] - s.db[mid * s.bands + best])).toBeLessThanOrEqual(0.25);
	});
});

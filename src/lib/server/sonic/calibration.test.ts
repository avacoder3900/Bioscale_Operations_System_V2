import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { applyCalibration, curveDbAt, parseCalibrationFile } from './calibration';

const FILE = readFileSync(fileURLToPath(new URL('./fixtures/CMM37247.txt', import.meta.url)), 'utf8');
const SR = 48_000;

function sine(hz: number, seconds: number, amp = 0.25): Float32Array {
	const x = new Float32Array(Math.round(seconds * SR));
	for (let i = 0; i < x.length; i++) x[i] = amp * Math.sin((2 * Math.PI * hz * i) / SR);
	return x;
}
function rmsDb(x: Float32Array, from: number, to: number): number {
	let s = 0;
	for (let i = from; i < to; i++) s += x[i] * x[i];
	return 10 * Math.log10(s / (to - from));
}

describe('parseCalibrationFile', () => {
	it('reads the Dayton iMM-6C file: sensitivity line and the Hz / dB table', () => {
		const c = parseCalibrationFile(FILE);
		expect(c.refHz).toBe(1000);
		expect(c.sensitivityDb).toBe(-36);
		expect(c.points.length).toBe(256);
		expect(c.points[0]).toEqual([20, -2.4]);
		expect(c.points[c.points.length - 1]).toEqual([20000, -3.7]);
	});
	it('refuses a file with no table', () => {
		expect(() => parseCalibrationFile('*1000Hz\t-36.0\n')).toThrow();
	});
	it('interpolates between rows and holds the ends', () => {
		const { points } = parseCalibrationFile(FILE);
		expect(curveDbAt(points, 10)).toBe(-2.4);
		expect(curveDbAt(points, 30000)).toBe(-3.7);
		expect(curveDbAt(points, 3629.56)).toBeCloseTo(-3.5, 5);
	});
});

describe('applyCalibration', () => {
	const { points } = parseCalibrationFile(FILE);
	for (const hz of [100, 1000, 3629.56, 7340.67, 15000]) {
		it(`raises a ${hz} Hz tone by the opposite of the curve`, () => {
			const x = sine(hz, 2);
			const y = applyCalibration(x, points, SR);
			expect(y.length).toBe(x.length);
			const a = Math.round(0.25 * SR);
			const b = Math.round(1.75 * SR);
			const gain = rmsDb(y, a, b) - rmsDb(x, a, b);
			expect(gain).toBeCloseTo(-curveDbAt(points, hz), 1);
		});
	}
	it('does not shift the sound in time', () => {
		const x = sine(1000, 1);
		const y = applyCalibration(x, points, SR);
		let err = 0;
		for (let i = 10_000; i < 40_000; i++) err = Math.max(err, Math.abs(y[i] - x[i]));
		expect(err).toBeLessThan(0.01);
	});
});

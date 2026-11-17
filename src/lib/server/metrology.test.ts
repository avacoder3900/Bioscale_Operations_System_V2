import { describe, it, expect, vi } from 'vitest';

vi.mock('$lib/server/particle', () => ({ callFunction: vi.fn(), getDevice: vi.fn(), getVariable: vi.fn() }));

import { expandGrid, expandProgram } from '$lib/metrology';
import { motionCommand, parseMetroStatus, parseMotion, toFirmwareUm, travelLimit, type ToolCalibration } from './metrology';

const cal = (xs = 1, ys = 1, xMax = 45000, yMax = 45000): ToolCalibration => ({
	x: { scale: xs, travelMaxUm: xMax },
	y: { scale: ys, travelMaxUm: yMax },
	stepDelayUs: 1200,
	settleMs: 300
});

describe('metrology paths', () => {
	it('expands a grid row by row in Y, X stepping across each row', () => {
		const pts = expandGrid({ x0: 0, x1: 2000, dx: 1000, y0: 0, y1: 1000, dy: 1000 });
		expect(pts.map((p) => [p.x, p.y])).toEqual([
			[0, 0], [1000, 0], [2000, 0],
			[0, 1000], [1000, 1000], [2000, 1000]
		]);
		expect(pts[0].label).toBe('R1C1');
		expect(pts[5].label).toBe('R2C3');
	});

	it('gives nothing for a grid with a zero step or reversed range', () => {
		expect(expandGrid({ x0: 0, x1: 1000, dx: 0, y0: 0, y1: 0, dy: 1 })).toEqual([]);
		expect(expandGrid({ x0: 1000, x1: 0, dx: 100, y0: 0, y1: 0, dy: 1 })).toEqual([]);
	});

	it('labels unlabelled list points by position', () => {
		expect(expandProgram({ kind: 'points', points: [{ label: '', x: 1, y: 2 }, { label: 'Edge', x: 3, y: 4 }] })).toEqual([
			{ label: 'P1', x: 1, y: 2 },
			{ label: 'Edge', x: 3, y: 4 }
		]);
	});
});

describe('metrology units', () => {
	it('sends real um divided by the axis scale', () => {
		// the axis really moves 1.02 um per firmware um, so 10200 real um is 10000 firmware um
		expect(toFirmwareUm(cal(1.02), 'x', 10200)).toBe(10000);
		expect(motionCommand({ op: 'xy', x: 10200, y: 5000 }, cal(1.02, 1))).toBe('xy,10000,5000');
	});

	it('reports status back in real um', () => {
		const raw = JSON.stringify({
			v: 1, fw: 109, role: 'master', link: 1, peer: 'MetroY-abc123', seq: 3, done: 3, busy: 0, err: 0, op: 'move', spd: 1200,
			x: { pos: 10000, homed: 1, lim: 0, he: 0, hm: 0, max: 45000, moving: 0 },
			y: { pos: 2000, homed: 1, lim: 1, he: 2000, hm: 1950, max: 40000, moving: 0 }
		});
		const st = parseMetroStatus(raw, cal(1.02, 1))!;
		expect(st.x!.pos).toBe(10200);
		expect(st.y!.limit).toBe(true);
		expect(st.y!.homeMeasured - st.y!.homeExpected).toBe(-50);
		expect(st.link).toBe(true);
	});

	it('names the error of a failed command', () => {
		const st = parseMetroStatus(JSON.stringify({ v: 1, err: 4, x: null, y: null }), cal())!;
		expect(st.errText).toBe('Limit Switch Stopped The Move');
	});

	it('refuses moves past the soft travel limit, including jogs from the known position', () => {
		expect(motionCommand({ op: 'move', axis: 'y', um: 30001 }, cal(1, 1, 45000, 30000))).toEqual({ error: expect.stringContaining('outside') });
		const known = parseMetroStatus(JSON.stringify({ v: 1, x: { pos: 44000 }, y: null }), cal())!;
		expect(motionCommand({ op: 'jog', axis: 'x', um: 2000 }, cal(), known)).toEqual({ error: expect.stringContaining('outside') });
		expect(motionCommand({ op: 'jog', axis: 'x', um: -2000 }, cal(), known)).toBe('jog,x,-2000');
	});

	it('never lets the soft limit exceed the firmware travel', () => {
		expect(travelLimit(cal(1, 1, 999999), 'x')).toBe(45000);
	});

	it('validates motion requests from the page', () => {
		expect(parseMotion({ op: 'move', axis: 'z', um: 1 })).toBe('Axis must be x or y');
		expect(parseMotion({ op: 'jog', axis: 'x', um: 'far' })).toBe('Distance must be a number');
		expect(parseMotion({ op: 'stop' })).toEqual({ op: 'stop' });
	});
});

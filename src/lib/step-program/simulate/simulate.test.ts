import { describe, expect, it } from 'vitest';
import { nominalScenario, simulate, startTipIndex, type SimScenario } from '.';
import { noTipHoverOps, probeOnce, pyRound, shiftAt } from './probe';
import { guardedZoneAt, wellPoint, zoneAtXY } from './geometry';
import { buildVectorProgram, REJECTED_PROBE, VECTOR_SPECS, type VectorProgramOptions } from '../__vectors__/build';
import { startLedger, tubeDepthFor } from '../tube-model';
import type { PlayArmStep, Step, StepProgram } from '../types';

const CAL = { x: 125.181, y: 173.247, z: 34.491 };
/** A compiled program (the newest fixture's calibration), 1 cart, channel A only: one batch of row V (h9 … h12). */
const prog = (over: Partial<VectorProgramOptions> = {}) =>
	buildVectorProgram({ ...VECTOR_SPECS['wax-1cart-fill'].options, channels: { c: false, b: false, a: true }, ...over });
const scen = (over: Partial<SimScenario> = {}): SimScenario => ({
	decisions: { 1: 'fill', 2: 'fill', 3: 'fill' },
	baseline: { x: 1.2, y: 0.8 },
	probes: [{ xSteps: 18, ySteps: 22 }],
	trackerTipIndex: 0,
	...over
});
const findStep = (steps: Step[], id: string): Step | undefined => {
	for (const s of steps) {
		if (s.id === id) return s;
		if (s.type === 'ifDecision') {
			const f = findStep(s.fill, id) ?? findStep(s.skip, id);
			if (f) return f;
		}
	}
	return undefined;
};

describe('pyRound = Python round(x, n)', () => {
	it('matches CPython (values printed by python 3)', () => {
		expect(pyRound(0.25, 1)).toBe(0.2);
		expect(pyRound(0.35, 1)).toBe(0.3);
		expect(pyRound(-0.25, 1)).toBe(-0.2);
		expect(pyRound(2.675, 2)).toBe(2.67);
		expect(pyRound(-4.6000000000000005, 1)).toBe(-4.6);
		expect(pyRound(1.2 - 1.9000000000000006, 1)).toBe(-0.7);
		expect(pyRound(-0.5 - 4.100000000000001, 1)).toBe(-4.6);
		expect(pyRound(0.05, 1)).toBe(0.1);
		expect(pyRound(9.96, 1)).toBe(10);
	});
});

describe('probeOnce (_probe_once)', () => {
	const micro = (ops: ReturnType<typeof probeOnce>['ops']) => ops.filter((o) => o.kind === 'move' && o.speed === 5);
	it('X on read 18, Y on read 22: coarse to fine, adjust (-0.7, -1.5) like the .py', () => {
		const r = probeOnce(CAL, 4, { x: 1.2, y: 0.8 }, { xSteps: 18, ySteps: 22 });
		expect(r.ok).toBe(true);
		expect(r.adj).toEqual({ x: -0.7, y: -1.5 });
		// X: 10, 20 (trips), back to 10, 11..18. Y: 10, 20, 30 (trips), back to 20, 21, 22.
		expect(micro(r.ops)).toHaveLength(11 + 6);
		// lift, onto the calibrator (planned), X start, 11 X moves, Y start, 6 Y moves, off the switches, lift
		expect(r.ops).toHaveLength(1 + 1 + 1 + 11 + 1 + 6 + 1 + 1);
		expect(r.ops[1]).toEqual({ kind: 'move', to: { x: CAL.x, y: CAL.y, z: CAL.z }, forceDirect: false });
		const x0 = CAL.x - 0.6;
		expect(r.ops[2]).toEqual({ kind: 'move', to: { x: x0, y: CAL.y - 6.5, z: CAL.z }, forceDirect: true, speed: 20 });
		// every step is the .py's own double: the shift accumulates by float addition
		expect(r.ops[3]).toEqual({ kind: 'move', to: { x: x0 - shiftAt(10), y: CAL.y - 6.5, z: CAL.z }, forceDirect: true, speed: 5 });
		expect(r.ops[6]).toEqual({ kind: 'move', to: { x: x0 - (0.1 + 0.1 + 0.1 + 0.1 + 0.1 + 0.1 + 0.1 + 0.1 + 0.1 + 0.1 + 0.1), y: CAL.y - 6.5, z: CAL.z }, forceDirect: true, speed: 5 });
		expect(r.ops[13]).toEqual({ kind: 'move', to: { x: x0 - shiftAt(18), y: CAL.y - 6.5, z: CAL.z }, forceDirect: true, speed: 5 });
		expect(r.ops[14]).toEqual({ kind: 'move', to: { x: CAL.x + 8.829, y: CAL.y - 7.5, z: CAL.z }, forceDirect: true, speed: 20 });
		expect(r.ops.at(-3)).toEqual({ kind: 'move', to: { x: CAL.x + 8.829, y: CAL.y - 7.5 - shiftAt(22), z: CAL.z }, forceDirect: true, speed: 5 });
		// off the switches, then the lift straight up: no rise to z + 20
		expect(r.ops.at(-2)).toEqual({ kind: 'move', to: { x: CAL.x + 2.0, y: CAL.y + 1.0, z: CAL.z }, forceDirect: true, speed: 20 });
		expect(r.ops.at(-1)).toEqual({ kind: 'lift' });
	});
	it('the switch closed on the first step from the start point: out the way it came in, then the .py walk', () => {
		const r = probeOnce(CAL, 4, { x: 0, y: 0 }, { xSteps: 1, ySteps: 1 });
		expect(r.adj).toEqual({ x: -0.2, y: -0.2 });
		const x0 = CAL.x - 0.6;
		const xs = r.ops.slice(3, 9).map((o) => (o.kind === 'move' ? o.to : null));
		expect(xs).toEqual([
			{ x: x0 - shiftAt(10), y: CAL.y - 6.5, z: CAL.z },
			{ x: x0, y: CAL.y - 6.5, z: CAL.z },
			{ x: x0 - 0.1, y: CAL.y - 6.5, z: CAL.z },
			{ x: CAL.x, y: CAL.y, z: CAL.z },
			{ x: x0, y: CAL.y - 6.5, z: CAL.z },
			{ x: x0 - 0.1, y: CAL.y - 6.5, z: CAL.z }
		]);
	});
	it('X never answers: coarse to step 40, fine to the last read 49, no Y sweep, rejected not reached', () => {
		const r = probeOnce(CAL, 4, { x: 1.2, y: 0.8 }, { xSteps: null, ySteps: 5 });
		expect(r.ok).toBe(false);
		expect(r.why).toBe('X limit switch not reached within 5mm');
		expect(micro(r.ops)).toHaveLength(4 + 9);
		expect(r.adj).toEqual({ x: -3.9, y: 0 });
	});
	it('the same adjust as the .py for every trip point', () => {
		for (const k of [...Array.from({ length: 50 }, (_, i) => i + 1), null]) {
			const r = probeOnce(CAL, 9, { x: 0.45, y: -0.15 }, { xSteps: k, ySteps: k });
			const py = (b: number) => pyRound(b - (k === null || k > 49 ? shiftAt(51) : shiftAt(k + 1)), 1);
			expect(r.adj.x).toBe(py(0.45));
			if (k !== null && k <= 49) expect(r.adj.y).toBe(py(-0.15));
		}
	});
	it('read 49 is the last read; 50 never happens', () => {
		expect(probeOnce(CAL, 9, { x: 0, y: 0 }, { xSteps: 49, ySteps: 1 }).ok).toBe(true);
		const r = probeOnce(CAL, 9, { x: 0, y: 0 }, { xSteps: 50, ySteps: 1 });
		expect(r.why).toBe('X limit switch not reached within 5mm');
	});
	it('Y not reached', () => {
		const r = probeOnce(CAL, 4, { x: 1.2, y: 0.8 }, { xSteps: 18, ySteps: null });
		expect(r.why).toBe('Y limit switch not reached within 5mm');
	});
	it('over max_tip_adjust: the .py message', () => {
		const r = probeOnce(CAL, 4, { x: -0.5, y: 0.3 }, { xSteps: 40, ySteps: 20 });
		expect(r.ok).toBe(false);
		expect(r.why).toBe('adjust (-4.6, -1.8) exceeds max_tip_adjust 4.0mm');
	});
	it('the No Tip hover: lift, planned to cal + (2, 1, 60) at 20 mm/s', () => {
		expect(noTipHoverOps(CAL)).toEqual([{ kind: 'lift' }, { kind: 'move', to: { x: CAL.x + 2.0, y: CAL.y + 1.0, z: CAL.z + 60 }, forceDirect: false, speed: 20 }]);
	});
});

describe('startTipIndex (spec §7.5)', () => {
	const p = (first: number, exact: boolean, refilled: boolean) => {
		const x = prog();
		x.setup.firstTipIndex = first;
		x.setup.tipIndexExact = exact;
		x.setup.tiprackRefilled = refilled;
		return x;
	};
	it('refilled → 0; exact → firstTipIndex; else max(tracker, first); tracker out of range → 0', () => {
		expect(startTipIndex(p(10, false, true), 30)).toBe(0);
		expect(startTipIndex(p(10, true, false), 30)).toBe(10);
		expect(startTipIndex(p(10, false, false), 30)).toBe(30);
		expect(startTipIndex(p(40, false, false), 30)).toBe(40);
		expect(startTipIndex(p(-1, false, false), 7)).toBe(7);
		expect(startTipIndex(p(-1, false, false), 400)).toBe(0);
	});
});

describe('geometry', () => {
	it('tube A3 top / bottom from the definition + slot 10 (y 271.5) + offset', () => {
		const x = prog({ tuberackOffset: { x: 0.5, y: -0.25, z: 1 } });
		// cosmas_and_damian_drybath_tuberack A3: x 64.5, y 73, z 67.25, depth 38.6
		expect(wellPoint(x, 'tuberack', 'A3', 'top')).toEqual({ x: 0 + 0.5 + 64.5, y: 271.5 - 0.25 + 73, z: 1 + 67.25 + 38.6 });
		expect(wellPoint(x, 'tuberack', 'A3', 'bottom')?.z).toBeCloseTo(68.25, 10);
		// cosmasanddamian_96_tiprack_20ul H12: x 113.38, y 12.74, z 21.62, depth 45.66; the fixture's tip rack offset y 5
		const h12 = wellPoint(x, 'tiprack', 'H12', 'top')!;
		expect(h12.x).toBeCloseTo(132.5 + 113.38, 9);
		expect(h12.y).toBeCloseTo(271.5 + 5 + 12.74, 9);
		expect(h12.z).toBeCloseTo(21.62 + 45.66, 9);
	});
	it('zones: the stage wins; only the scan is guarded, and only below liftedZ (§14.23)', () => {
		const x = prog();
		expect(zoneAtXY(x, { x: 210, y: 220 })).toBe('stage');
		expect(guardedZoneAt(x, { x: 210, y: 220, z: 85 })).toBeNull(); // stage: open to arm plays
		expect(guardedZoneAt(x, { x: 59, y: 204, z: 26 })).toBeNull(); // calibrator: open to arm plays
		const scan = (findStep(x.tracks.ot2, 'ot2.c1.scan.move') as Extract<Step, { type: 'move' }>).to;
		expect(guardedZoneAt(x, scan)).toBe('scan');
		expect(guardedZoneAt(x, { ...scan, z: 180 })).toBeNull();
		expect(zoneAtXY(x, { x: 63, y: 342 })).toBe('tube');
		expect(zoneAtXY(x, { x: 5, y: 5 })).toBe('open');
	});
});

describe('simulate', () => {
	it('start-up: lift (no start home), pick-up at the start tip, the probe, the engine aspirate at the ledger depth', () => {
		const x = prog({ tip: { firstTipIndex: 16, exact: false, refilled: false } });
		const r = simulate(x, scen({ trackerTipIndex: 21 }));
		expect(r.error).toBeNull();
		const types = r.ot2.slice(0, 2).map((c) => [c.commandType, c.params]);
		expect(types).toEqual([
			['home', { axes: ['rightZ'] }],
			['pickUpTip', { pipetteId: 'pipette', labwareId: 'tiprack', wellName: 'F3', wellLocation: { origin: 'top', offset: { x: 0, y: 0, z: 0 } } }]
		]);
		const asp = r.ot2.filter((c) => c.stepId === 'ot2.start.park.aspirate');
		// the ledger: the whole tube, the first batch (8.4 µL) + the 11.5 µL remainder
		const below = tubeDepthFor(x.setup.tubeModel, startLedger(x.setup).sources.A3, 19.9)!;
		expect(below).toBeGreaterThan(30);
		expect(asp).toEqual([
			{
				commandType: 'aspirate',
				params: { pipetteId: 'pipette', labwareId: 'tuberack', wellName: 'A3', wellLocation: { origin: 'top', offset: { x: 0, y: 0, z: -below } }, volume: 19.9, flowRate: 7.56 },
				stepId: 'ot2.start.park.aspirate'
			}
		]);
	});

	it('after a blow-out the next aspirate is still the one engine aspirate (the engine prepares the plunger, §14.2)', () => {
		const r = simulate(prog({ carts: 2 }), scen());
		const asp = r.ot2.filter((c) => c.stepId === 'ot2.c1.fill.park.aspirate').map((c) => c.commandType);
		expect(asp).toEqual(['aspirate']);
		expect(r.ot2.some((c) => c.commandType === 'prepareToAspirate' || c.commandType === 'aspirateInPlace')).toBe(false);
	});

	it('park: a moveToWell at the ledger depth for max(holding, remainder)', () => {
		const r = simulate(prog(), scen());
		const park = r.ot2.filter((c) => c.stepId === 'ot2.start.park.park');
		expect(park.map((c) => c.commandType)).toEqual(['moveToWell']);
		expect(park[0].params).toMatchObject({ pipetteId: 'pipette', labwareId: 'tuberack', wellName: 'A3', wellLocation: { origin: 'top' }, forceDirect: false });
	});

	it('touch tip: radius 1, speed 60 at the vOffset (§14.4)', () => {
		const r = simulate(prog(), scen());
		const t = r.ot2.find((c) => c.commandType === 'touchTip');
		expect(t?.params).toEqual({ pipetteId: 'pipette', labwareId: 'tuberack', wellName: 'A3', wellLocation: { origin: 'top', offset: { x: 0, y: 0, z: -2.3 } }, radius: 1, speed: 60 });
	});

	it('the hole moves carry the probed adjust; dispense is in place at 0.325 × flow', () => {
		const r = simulate(prog(), scen());
		const arrive = r.ot2.find((c) => c.stepId === 'ot2.c1.fill.b1.h9.arrive');
		// V2 of the cart at (199.181, 226.647, 84.8) turned 90°: (217.181, 226.647), dz +0.1; adjust (-0.7, -1.5)
		expect(arrive?.params).toEqual({ pipetteId: 'pipette', coordinates: { x: 217.181 + -0.7, y: 226.647 + -1.5, z: 89.9 }, forceDirect: false });
		const hop = r.ot2.find((c) => c.stepId === 'ot2.c1.fill.b1.h10.hop');
		expect(hop?.params).toEqual({ pipetteId: 'pipette', coordinates: { x: 217.181 + -0.7, y: 220.647 + -1.5, z: 89.8 }, forceDirect: true });
		const d = r.ot2.find((c) => c.stepId === 'ot2.c1.fill.b1.h10.dispense');
		expect(d?.params).toEqual({ pipetteId: 'pipette', volume: 2.2, flowRate: 2.457 });
	});

	it('wind-down blow-out only when the tip still holds wax (the .py: if holding and wax)', () => {
		const filled = simulate(prog(), scen());
		expect(filled.ot2.some((c) => c.stepId === 'ot2.end.blowout')).toBe(false);
		const skipped = simulate(prog(), scen({ decisions: { 1: 'skip' } }));
		expect(skipped.error).toBeNull();
		expect(skipped.ot2.filter((c) => c.stepId === 'ot2.end.blowout').map((c) => c.commandType)).toEqual(['blowout']);
		expect(skipped.finalVars.holding).toBe(0);
		// a skipped cart: the arm plays fail (it fires the bottom trapdoor), no withdraw
		expect(skipped.arm.filter((a) => a.path === '/replay/start').map((a) => a.stepId)).toEqual(['arm.start.grab', 'arm.c1.skip.fail']);
		expect(skipped.arm.some((a) => a.path === '/gpio/status')).toBe(true);
	});

	it('arm-chute: the barcode is read through the arm Pi', () => {
		const r = simulate(prog({ scanSource: 'arm-chute' }), scen({ barcodes: { 1: 'abc' } }));
		expect(r.error).toBeNull();
		expect(r.arm.filter((a) => a.path === '/barcode/scan')).toEqual([{ method: 'POST', path: '/barcode/scan', body: { timeout_ms: 5000 }, stepId: 'ot2.c1.scan.read' }]);
		expect(r.finalVars['cart.1.barcode']).toBe('abc');
	});

	it('playArm sends the pre-check, the replay start, the wait and the arrival check', () => {
		const x = prog();
		const grab = findStep(x.tracks.arm, 'arm.start.grab') as PlayArmStep;
		const r = simulate(x, scen());
		expect(r.arm.filter((a) => a.stepId === 'arm.start.grab')).toEqual([
			{ method: 'GET', path: '/servos', stepId: 'arm.start.grab' },
			{
				method: 'POST',
				path: '/replay/start',
				body: { source: `recording:${grab.recording}`, loops: 1, triggered_by: { _id: 'step-runner', username: 'Step Runner' }, enforce_preflight: true, preflight_tolerance_steps: 50 },
				stepId: 'arm.start.grab'
			},
			{ method: 'GET', path: '/sessions/active', stepId: 'arm.start.grab' },
			{ method: 'GET', path: '/servos', stepId: 'arm.start.grab' }
		]);
	});

	it('timeline: the arm grab starts only after calibrated; the OT-2 scan only after onStage:1', () => {
		const r = simulate(prog(), scen());
		const t = (id: string) => r.timeline.find((x) => x.stepId === id)!;
		expect(t('arm.start.grab').startS).toBeGreaterThanOrEqual(t('ot2.start.calibrated').startS);
		expect(t('ot2.c1.scan.lift').startS).toBeGreaterThanOrEqual(t('arm.start.on-stage').startS);
		expect(t('arm.c1.fill.withdraw').startS).toBeGreaterThanOrEqual(t('ot2.c1.fill.filled').startS);
	});

	it('probe rejected twice: the run fails with the .py message, then Safe Stop', () => {
		const r = simulate(prog(), scen({ baseline: { x: -6, y: 1.2 }, probes: [REJECTED_PROBE, REJECTED_PROBE] }));
		expect(r.error).toMatch(/^Tip calibration REJECTED twice \(adjust \(-10\.6, -0\.9\) exceeds max_tip_adjust 10\.0mm\)/);
		const stop = r.ot2.filter((c) => c.stepId.startsWith('safe.')).map((c) => [c.stepId, c.commandType]);
		expect(stop).toEqual([
			['safe.lift', 'home'],
			['safe.tube', 'moveToWell'],
			['safe.lift-drop', 'home'],
			['safe.drop', 'moveToAddressableAreaForDropTip'],
			['safe.drop', 'dropTipInPlace'],
			['safe.home', 'home']
		]);
		expect(r.arm).toEqual([]);
		expect(r.finalVars.tipIndex).toBe(18); // the BIMS exact tip 16, two tips
	});

	it('reagent fields: probe geometry, a bottom blow-out, the Safe Stop blows back into the held tube', () => {
		const geo = { xStart: { dx: -1.4, dy: -7.0 }, yStart: { dx: 8.829, dy: -7.5 }, exit: { dx: 2, dy: 1 } };
		const r1 = probeOnce(CAL, 4, { x: 1.2, y: 0.8 }, { xSteps: 18, ySteps: 22 }, geo);
		expect(r1.ops[2]).toEqual({ kind: 'move', to: { x: CAL.x - 1.4, y: CAL.y - 7.0, z: CAL.z }, forceDirect: true, speed: 20 });
		expect(r1.adj).toEqual({ x: -0.7, y: -1.5 });
		const x = prog();
		for (const s of x.safeStop) {
			if (s.type === 'moveToWell' || s.type === 'blowOut') s.well = 'held';
			if (s.type === 'blowOut') Object.assign(s, { origin: 'bottom', offset: { x: 0, y: 0, z: 2.4 } });
		}
		const blow = findStep(x.tracks.ot2, 'ot2.c1.fill.b1.blowout');
		Object.assign(blow!, { origin: 'bottom', offset: { x: 0, y: 0, z: 2.4 } });
		const ok = simulate(x, scen());
		expect(ok.error).toBeNull();
		const bo = ok.ot2.find((c) => c.stepId === 'ot2.c1.fill.b1.blowout')!;
		expect(bo.params.wellLocation).toEqual({ origin: 'bottom', offset: { x: 0, y: 0, z: 2.4 } });
		// A run failure while the tip holds liquid: the Safe Stop goes to the held tube (A3) and blows out at its bottom.
		const w = findStep(x.tracks.ot2, 'ot2.c1.wait-on-stage');
		Object.assign(w!, { timeoutS: 0.001 });
		const arm = x.tracks.arm;
		x.tracks.arm = [arm[0], { id: 'arm.hold', label: 'Hold', type: 'delay', seconds: 1000 }, ...arm.slice(1)];
		const failed = simulate(x, scen());
		expect(failed.error).toMatch(/Timed Out/);
		const safe = failed.ot2.filter((c) => c.stepId === 'safe.tube' || c.stepId === 'safe.blowout');
		expect(safe.map((c) => [c.stepId, c.params.wellName])).toEqual([['safe.tube', 'A3'], ['safe.blowout', 'A3']]);
		expect(safe[1].params.wellLocation).toEqual({ origin: 'bottom', offset: { x: 0, y: 0, z: 2.4 } });
	});

	it('a rack run out wraps to A1 (the Tiprack Empty pause, Resume from A1)', () => {
		const x = prog({ tip: { firstTipIndex: 95, exact: true, refilled: false } });
		const r = simulate(x, scen({ baseline: { x: -6, y: 1.2 }, probes: [REJECTED_PROBE, { xSteps: 1, ySteps: 20 }] }));
		expect(r.error).toBeNull();
		expect(r.ot2.filter((c) => c.commandType === 'pickUpTip').map((c) => c.params.wellName)).toEqual(['H12', 'A1']);
	});

	it('Safe Travel lift: moveToCoordinates straight up at the current x/y; nothing when already higher; a Z home from an unknown position', () => {
		const x = prog();
		const lift = findStep(x.tracks.ot2, 'ot2.c1.scan.lift');
		if (lift?.type !== 'lift') throw new Error('no lift');
		lift.toZ = 140;
		const first = findStep(x.tracks.ot2, 'ot2.start.lift');
		if (first?.type !== 'lift') throw new Error('no lift');
		first.toZ = 140;
		// No start home in the program: the position is unknown, so the lift is a Z home.
		expect(simulate(x, scen()).ot2.filter((c) => c.stepId === 'ot2.start.lift').map((c) => [c.commandType, c.params])).toEqual([['home', { axes: ['rightZ'] }]]);
		// After a home the gantry is at the top: nothing.
		x.tracks.ot2.unshift({ id: 'test.home', type: 'home', label: 'Home', group: 'Start-Up' });
		const r = simulate(x, scen());
		expect(r.ot2.filter((c) => c.stepId === 'ot2.start.lift')).toEqual([]);
		// parked in the tube: the tube's x / y
		const tube = wellPoint(x, 'tuberack', 'A3', 'top')!;
		expect(r.ot2.filter((c) => c.stepId === 'ot2.c1.scan.lift').map((c) => c.params)).toEqual([
			{ pipetteId: 'pipette', coordinates: { x: tube.x, y: tube.y, z: 140 }, forceDirect: true }
		]);
	});

	it('dropTip: the fixed trash with the recorded params (§14.3), then drop in place', () => {
		const r = simulate(prog(), scen());
		expect(r.ot2.filter((c) => c.stepId === 'ot2.end.drop')).toEqual([
			{ commandType: 'moveToAddressableAreaForDropTip', params: { pipetteId: 'pipette', addressableAreaName: 'fixedTrash', offset: { x: 0, y: 0, z: 0 }, forceDirect: false, alternateDropLocation: true, ignoreTipConfiguration: true }, stepId: 'ot2.end.drop' },
			{ commandType: 'dropTipInPlace', params: { pipetteId: 'pipette', homeAfter: false }, stepId: 'ot2.end.drop' }
		]);
	});

	it('errors: no decision in the scenario, a deadlock, a wait timeout', () => {
		expect(simulate(prog(), scen({ decisions: {} })).error).toBe('Scenario has no decision for cart 1');
		const dead: StepProgram = prog();
		dead.tracks.arm.unshift({ id: 'arm.x', label: 'Wait', type: 'waitFor', name: 'never' });
		expect(simulate(dead, scen()).error).toMatch(/^Deadlock: waiting for .*never/);
		const timed: StepProgram = prog();
		timed.tracks.arm.unshift({ id: 'arm.x', label: 'Wait', type: 'waitFor', name: 'never', timeoutS: 5 });
		const t = simulate(timed, scen());
		expect(t.error).toBe('Wait For never Timed Out');
	});

	it('the nominal scenario simulates every vector program cleanly', () => {
		for (const spec of Object.values(VECTOR_SPECS)) {
			const x = buildVectorProgram(spec.options);
			expect(simulate(x, nominalScenario(x)).error).toBeNull();
		}
	});
});

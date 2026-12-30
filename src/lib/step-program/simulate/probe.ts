/**
 * The tip calibrator probe, expanded move by move (STEP-PROGRAM-1 §6.4) — a
 * port of _probe_once / _no_tip_prompt / the reject-retry rules of
 * pick_up_and_calibrate_tip(pick_up=False) in protocols/Wax_Filling_GEN7_ArmStage.py.
 * The serial reads are replaced by an outcome: on which read of the .py's
 * 0.1 mm walk the X / Y limit switch answers (the switch is closed from that
 * step on). The shift is accumulated with the same float additions as the
 * .py (0.1 + 0.1 + …), so every coordinate is the same double the .py sends.
 *
 * Experimental mode searches faster than the .py (services/ot2-step-runner/
 * probe.py, 2026-12-08), with the same result: 1.0 mm steps to the first
 * trip, back off 1.0 mm, 0.1 mm steps to the trip point; and no rise to
 * z + 20 before the closing lift (a Z-only home from the same x/y).
 */
import { WAX_PROBE_GEOMETRY, type Point3, type ProbeGeometry, type ProbeTipStep } from '../types';

/** One motion the probe makes: a lift (Z-only home) or a moveToCoordinates. */
export type ProbeOp =
	| { kind: 'lift' }
	| { kind: 'move'; to: Point3; forceDirect: boolean; speed?: number };

export interface ProbeOutcome {
	/** The read (1-based, one read after each 0.1 mm step) on which the X switch answers; null = never. */
	xSteps: number | null;
	ySteps: number | null;
}

export interface ProbeOnceResult {
	ops: ProbeOp[];
	adj: { x: number; y: number };
	ok: boolean;
	/** The .py's reason text when rejected ('' when ok). */
	why: string;
}

/** Python's round(x, nd) for floats: the exact binary value, ties to even. */
export function pyRound(x: number, nd: number): number {
	if (!Number.isFinite(x) || x === 0) return x;
	const neg = x < 0;
	const s = Math.abs(x).toPrecision(100);
	if (s.includes('e')) return Number(x.toFixed(nd));
	const [ip, fp = ''] = s.split('.');
	const keep = fp.slice(0, nd).padEnd(nd, '0');
	const rest = fp.slice(nd);
	let digits = ip + keep;
	let up = false;
	if (rest.length) {
		const first = rest.charCodeAt(0) - 48;
		const tailNonZero = /[1-9]/.test(rest.slice(1));
		if (first > 5 || (first === 5 && tailNonZero)) up = true;
		else if (first === 5 && !tailNonZero) up = (digits.charCodeAt(digits.length - 1) - 48) % 2 === 1;
	}
	if (up) {
		// add one in the last place
		const arr = digits.split('').map((d) => d.charCodeAt(0) - 48);
		let i = arr.length - 1;
		while (i >= 0) {
			if (arr[i] === 9) {
				arr[i] = 0;
				i--;
			} else {
				arr[i]++;
				break;
			}
		}
		if (i < 0) arr.unshift(1);
		digits = arr.join('');
	}
	const intPart = digits.slice(0, digits.length - nd) || '0';
	const fracPart = nd > 0 ? digits.slice(digits.length - nd) : '';
	const v = Number(nd > 0 ? `${intPart}.${fracPart}` : intPart);
	return neg ? -v : v;
}

/** Python's str(float) for the values the probe reports ("4.0", "-4.6"). */
export function pyFloatStr(x: number): string {
	if (Number.isInteger(x)) return `${x}.0`;
	return String(x);
}

/** 1.0 mm coarse steps = 10 of the .py's 0.1 mm steps. */
export const FINE_PER_COARSE = 10;
/** The .py reads after steps 1..49 (shift 0.1 .. 4.9); its step 50 is never read. */
export const LAST_READ = 49;
/** mm/s of every move against or away from a switch (the .py's sweep speed). */
export const STEP_SPEED = 5;

/** The .py's shift before its n-th step: 0.1 added n times by float addition (0 = the start point). */
export function shiftAt(n: number): number {
	let s = 0;
	for (let i = 0; i < n; i++) s += 0.1;
	return s;
}

/**
 * One coarse-to-fine sweep, as probe.py's sweep(): coarse steps on the .py's
 * steps 10, 20, 30, 40; after a coarse trip at c, back off to c − 10 and walk
 * 0.1 mm steps; a trip on that walk's first step backs off one more coarse
 * step (down to the start point), and from the start point it leaves the way
 * it came in (reenter, at 20 mm/s) and walks from the start point as the .py.
 * Returns the moves and the step whose read answered (null = never).
 */
function sweep(at: (n: number) => Point3, reenter: Point3[], answersOn: number | null): { ops: ProbeOp[]; hit: number | null } {
	const ops: ProbeOp[] = [];
	const closed = (n: number) => answersOn !== null && n >= answersOn;
	const step = (n: number) => ops.push({ kind: 'move', to: at(n), forceDirect: true, speed: STEP_SPEED });
	const fine = (from: number): number | null => {
		let n = from;
		while (n < LAST_READ) {
			n += 1;
			step(n);
			if (closed(n)) return n;
		}
		return null;
	};
	let n = 0;
	let trip: number | null = null;
	for (let c = FINE_PER_COARSE; c <= LAST_READ; c += FINE_PER_COARSE) {
		step(c);
		if (closed(c)) {
			trip = c;
			break;
		}
		n = c;
	}
	if (trip === null) return { ops, hit: fine(n) };
	let back = trip - FINE_PER_COARSE;
	for (;;) {
		step(back);
		const hit = fine(back);
		if (hit === null || hit > back + 1) return { ops, hit };
		if (back === 0) break;
		back = Math.max(back - FINE_PER_COARSE, 0);
	}
	for (const to of reenter) ops.push({ kind: 'move', to, forceDirect: true, speed: 20 });
	return { ops, hit: fine(0) };
}

/** The .py's offset: baseline − its shift one step past the trip (5.1 when never reached). */
function offsetFor(baseline: number, hit: number | null): number {
	return pyRound(baseline - shiftAt((hit ?? LAST_READ + 1) + 1), 1);
}

/** _probe_once: lift, onto the calibrator, the X sweep, the Y sweep (only when X answered), off the switches, lift. */
export function probeOnce(
	cal: { x: number; y: number; z: number },
	maxAdjust: number,
	baseline: { x: number; y: number },
	outcome: ProbeOutcome,
	/** Sweep starts and exit (types.ts ProbeGeometry); omitted = the wax p20 tip's. */
	geometry: ProbeGeometry = WAX_PROBE_GEOMETRY
): ProbeOnceResult {
	const g = geometry;
	const ops: ProbeOp[] = [{ kind: 'lift' }, { kind: 'move', to: { x: cal.x, y: cal.y, z: cal.z }, forceDirect: false }];
	const xStart = { x: cal.x + g.xStart.dx, y: cal.y + g.xStart.dy, z: cal.z };
	ops.push({ kind: 'move', to: xStart, forceDirect: true, speed: 20 });
	const sx = sweep((n) => ({ x: xStart.x - shiftAt(n), y: xStart.y, z: cal.z }), [{ x: cal.x, y: cal.y, z: cal.z }, xStart], outcome.xSteps);
	ops.push(...sx.ops);
	const xOk = sx.hit !== null;
	const xOffset = offsetFor(baseline.x, sx.hit);
	let yOffset = 0.0;
	let yOk = false;
	if (sx.hit !== null) {
		const xEnd = { x: xStart.x - shiftAt(sx.hit), y: xStart.y, z: cal.z };
		const yStart = { x: cal.x + g.yStart.dx, y: cal.y + g.yStart.dy, z: cal.z };
		ops.push({ kind: 'move', to: yStart, forceDirect: true, speed: 20 });
		const sy = sweep((n) => ({ x: yStart.x, y: yStart.y - shiftAt(n), z: cal.z }), [xEnd, yStart], outcome.ySteps);
		ops.push(...sy.ops);
		yOk = sy.hit !== null;
		yOffset = offsetFor(baseline.y, sy.hit);
	}
	ops.push({ kind: 'move', to: { x: cal.x + g.exit.dx, y: cal.y + g.exit.dy, z: cal.z }, forceDirect: true, speed: 20 });
	ops.push({ kind: 'lift' });
	const adj = { x: xOffset, y: yOffset };
	if (!xOk) return { ops, adj, ok: false, why: 'X limit switch not reached within 5mm' };
	if (!yOk) return { ops, adj, ok: false, why: 'Y limit switch not reached within 5mm' };
	if (Math.abs(xOffset) > maxAdjust || Math.abs(yOffset) > maxAdjust) {
		return { ops, adj, ok: false, why: `adjust (${pyFloatStr(xOffset)}, ${pyFloatStr(yOffset)}) exceeds max_tip_adjust ${pyFloatStr(maxAdjust)}mm` };
	}
	return { ops, adj, ok: true, why: '' };
}

/** _no_tip_prompt's motion: lift, then a planned move at 20 mm/s to the hover point cal + (2, 1, 60). */
export function noTipHoverOps(cal: { x: number; y: number; z: number }): ProbeOp[] {
	return [{ kind: 'lift' }, { kind: 'move', to: { x: cal.x + 2.0, y: cal.y + 1.0, z: cal.z + 60 }, forceDirect: false, speed: 20 }];
}

/** The .py's message when the second tip is rejected too (the run fails with it). */
export function rejectedTwiceMessage(why: string): string {
	return (
		`Tip calibration REJECTED twice (${why}). Refusing to continue at nominal: ` +
		`the cart location is taught tip-neutral, so nominal is off the hole, not ` +
		`merely uncorrected. Check the calibrator fixture, or raise the max tip ` +
		`adjust for this robot in BIMS if the reading is genuinely normal for it, then re-run.`
	);
}

/** Every point a probe can visit, for the bounds check: the sweeps at their 5 mm extremes and the hover. */
export function probeExtremes(step: ProbeTipStep): Point3[] {
	const c = step.calibrator;
	const g = step.geometry ?? WAX_PROBE_GEOMETRY;
	return [
		{ x: c.x, y: c.y, z: c.z },
		{ x: c.x + g.xStart.dx, y: c.y + g.xStart.dy, z: c.z },
		{ x: c.x + g.xStart.dx - 5.1, y: c.y + g.xStart.dy, z: c.z },
		{ x: c.x + g.yStart.dx, y: c.y + g.yStart.dy, z: c.z },
		{ x: c.x + g.yStart.dx, y: c.y + g.yStart.dy - 5.1, z: c.z },
		{ x: c.x + g.exit.dx, y: c.y + g.exit.dy, z: c.z },
		{ x: c.x + 2.0, y: c.y + 1.0, z: c.z + 60 }
	];
}

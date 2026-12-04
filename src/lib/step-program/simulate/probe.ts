/**
 * The tip calibrator probe, expanded move by move (STEP-PROGRAM-1 §6.4) — a
 * port of _probe_once / _no_tip_prompt / the reject-retry rules of
 * pick_up_and_calibrate_tip(pick_up=False) in protocols/Wax_Filling_GEN7_ArmStage.py.
 * The serial reads are replaced by an outcome: on which read the X / Y limit
 * switch answers. The shift is accumulated with the same float additions as the
 * .py (0.1 + 0.1 + …), so every coordinate is the same double the .py sends.
 */
import type { Point3, ProbeTipStep } from '../types';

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

/**
 * One sweep: from `start` move in −x (axis 'x') or −y (axis 'y') 0.1 mm per step
 * at 5 mm/s, reading after each step, up to 5 mm. Returns the moves, whether
 * the switch answered and the final shift (the .py's `shift` after the loop).
 */
function sweep(start: Point3, axis: 'x' | 'y', answersOn: number | null): { ops: ProbeOp[]; reached: boolean; shift: number } {
	const ops: ProbeOp[] = [];
	let limitReached = false;
	let shift = 0.1;
	let reads = 0;
	while (!limitReached) {
		const to = axis === 'x' ? { x: start.x - shift, y: start.y, z: start.z } : { x: start.x, y: start.y - shift, z: start.z };
		ops.push({ kind: 'move', to, forceDirect: true, speed: 5 });
		shift += 0.1;
		if (shift > 5) break;
		reads += 1;
		limitReached = answersOn !== null && reads >= answersOn;
	}
	return { ops, reached: limitReached, shift };
}

/** _probe_once: lift, onto the calibrator, the X sweep, the Y sweep (only when X answered), the exit moves, lift. */
export function probeOnce(
	cal: { x: number; y: number; z: number },
	maxAdjust: number,
	baseline: { x: number; y: number },
	outcome: ProbeOutcome
): ProbeOnceResult {
	const ops: ProbeOp[] = [{ kind: 'lift' }, { kind: 'move', to: { x: cal.x, y: cal.y, z: cal.z }, forceDirect: false }];
	let xPos = cal.x - 0.6;
	let yPos = cal.y - 6.5;
	ops.push({ kind: 'move', to: { x: xPos, y: yPos, z: cal.z }, forceDirect: true, speed: 20 });
	const sx = sweep({ x: xPos, y: yPos, z: cal.z }, 'x', outcome.xSteps);
	ops.push(...sx.ops);
	const xOk = sx.reached;
	const xOffset = pyRound(baseline.x - sx.shift, 1);
	let yOffset = 0.0;
	let yOk = false;
	if (xOk) {
		xPos = cal.x + 8.829;
		yPos = cal.y - 7.5;
		ops.push({ kind: 'move', to: { x: xPos, y: yPos, z: cal.z }, forceDirect: true, speed: 20 });
		const sy = sweep({ x: xPos, y: yPos, z: cal.z }, 'y', outcome.ySteps);
		ops.push(...sy.ops);
		yOk = sy.reached;
		yOffset = pyRound(baseline.y - sy.shift, 1);
	}
	ops.push({ kind: 'move', to: { x: cal.x + 2.0, y: cal.y + 1.0, z: cal.z }, forceDirect: true, speed: 20 });
	ops.push({ kind: 'move', to: { x: cal.x + 2.0, y: cal.y + 1.0, z: cal.z + 20 }, forceDirect: true, speed: 20 });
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
	return [
		{ x: c.x, y: c.y, z: c.z },
		{ x: c.x - 0.6, y: c.y - 6.5, z: c.z },
		{ x: c.x - 0.6 - 5.1, y: c.y - 6.5, z: c.z },
		{ x: c.x + 8.829, y: c.y - 7.5, z: c.z },
		{ x: c.x + 8.829, y: c.y - 7.5 - 5.1, z: c.z },
		{ x: c.x + 2.0, y: c.y + 1.0, z: c.z },
		{ x: c.x + 2.0, y: c.y + 1.0, z: c.z + 20 },
		{ x: c.x + 2.0, y: c.y + 1.0, z: c.z + 60 }
	];
}

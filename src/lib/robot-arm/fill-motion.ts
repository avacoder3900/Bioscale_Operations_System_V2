/**
 * Stage page Fill Motion: the moves it plays over the selected holes (pure).
 *
 * Wax (p20) plays the Experimental run's own approach: the Step Program
 * compiler's holeApproach() (src/lib/step-program/compile/hole-approach.ts),
 * which the compiler's dispense_batch() is built from, so the two cannot drift.
 * The run's arrive settle, and each hole's dispense time (its Setup gate volume
 * at the run's cart dispense flow) as the dwell. No speed is sent: the run
 * sends none either. Lifts are the page's lift (a Z home, all the way up),
 * never lower than the run's lift.
 *
 * Reagent (p300) keeps the page's own approach for now (2026-12-10): a reagent
 * Step Program compiler is being designed; when it lands, reagentFillMotion
 * switches to its approach the way waxFillMotion uses the wax one.
 */
import { ARRIVE_SETTLE_S, dispenseSeconds, holeApproach, type ApproachHole } from '$lib/step-program/compile/hole-approach';
import { gateVolume } from '$lib/step-program/compile/plan';
import type { GateVolumes } from './gate-volumes';
import { STAGE_PREJUMP_MM, type StageHole } from './stage-geometry';

export interface Point {
	x: number;
	y: number;
	z: number;
}

export type FillOp =
	/** A new hole starts (progress; pause / stop are honoured here). */
	| { kind: 'hole'; hole: string; n: number; of: number }
	/** All the way up. */
	| { kind: 'lift' }
	/** To a tip-neutral point; the page adds the tip's adjust. direct false = planned (XY at the top, then down). */
	| { kind: 'move'; to: Point; direct: boolean; speed?: number }
	/** Hold still (arrive settle, dispense time, dwell). */
	| { kind: 'wait'; ms: number }
	/** The tip is at the dispense height: read the position. */
	| { kind: 'atDepth' };

/** The run's row of a hole (X, W, V): the compiler compares rows by this. */
const rowOf = (name: string) => name.replace(/\d+$/, '');

/**
 * Wax: the selected holes (in fill order) as one trip of the run. A row change
 * lifts and arrives anew, as in the run; holes of one row rise and hop.
 * dispenseDepth: mm below the rim (negative = hover), as the run's.
 */
export function waxFillMotion(holes: readonly StageHole[], dispenseDepth: number, gateVolumes: GateVolumes): FillOp[] {
	const trip: ApproachHole[] = holes.map((h) => ({ name: h.name, row: rowOf(h.name), x: h.x, y: h.y, z: h.z }));
	const ops: FillOp[] = [];
	trip.forEach((h, idx) => {
		ops.push({ kind: 'hole', hole: h.name, n: idx + 1, of: trip.length });
		for (const m of holeApproach(trip, idx, dispenseDepth)) {
			if (m.kind === 'lift') ops.push({ kind: 'lift' });
			else if (m.kind === 'arriveSettle') ops.push({ kind: 'wait', ms: Math.round(ARRIVE_SETTLE_S * 1000) });
			else ops.push({ kind: 'move', to: { ...m.to }, direct: m.kind !== 'arrive' });
		}
		ops.push({ kind: 'atDepth' });
		ops.push({ kind: 'wait', ms: Math.round(dispenseSeconds(gateVolume(holes[idx].gate, gateVolumes)) * 1000) });
	});
	// leave(): straight up after the trip.
	if (trip.length) ops.push({ kind: 'lift' });
	return ops;
}

/**
 * Reagent: each hole on its own, as the page has always done: all the way up,
 * over the well to rim + pre-jump, down to the dispense height, dwell, back to
 * the pre-jump height, all the way up. speed: mm/s cap, or none.
 */
export function reagentFillMotion(holes: readonly StageHole[], dispenseDepth: number, o: { dwellMs: number; speed?: number }): FillOp[] {
	const ops: FillOp[] = [];
	const sp = o.speed ? { speed: o.speed } : {};
	holes.forEach((h, idx) => {
		ops.push({ kind: 'hole', hole: h.name, n: idx + 1, of: holes.length });
		ops.push({ kind: 'lift' });
		ops.push({ kind: 'move', to: { x: h.x, y: h.y, z: h.z + STAGE_PREJUMP_MM }, direct: false, ...sp });
		ops.push({ kind: 'move', to: { x: h.x, y: h.y, z: h.z - dispenseDepth }, direct: true, ...sp });
		ops.push({ kind: 'atDepth' });
		ops.push({ kind: 'wait', ms: Math.max(0, o.dwellMs) });
		ops.push({ kind: 'move', to: { x: h.x, y: h.y, z: h.z + STAGE_PREJUMP_MM }, direct: true, ...sp });
		ops.push({ kind: 'lift' });
	});
	return ops;
}

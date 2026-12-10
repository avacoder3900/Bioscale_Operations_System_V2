/**
 * dispense_batch()'s way into each hole of a trip, as motion only (pure). The
 * compiler (arm-wax-line.ts dispenseBatch) turns these into its steps, and the
 * Stage page's Fill Motion plays the same list, so the two can never differ.
 *
 * Per hole:
 *   first hole of the trip, or a row change:  lift · arrive (planned) over it at
 *                                             rim + PREJUMP_MM · arrive settle
 *   otherwise:                                rise straight up over the last hole ·
 *                                             hop across at the same height
 *   then:                                     straight down to rim − dispense depth
 * After the trip's last hole the compiler lifts (leave()).
 */
import type { Point3 } from '../types';
import { CART_DISPENSE_FLOW_UL_S, DELAY_DEFAULTS, PREJUMP_MM } from './constants';

export interface ApproachHole {
	name: string;
	/** 'X' | 'W' | 'V' */
	row: string;
	/** Tip-neutral rim, deck mm. */
	x: number;
	y: number;
	z: number;
}

export type ApproachMove =
	/** The lift rule (a Z home, or a straight rise to the Safe Height). */
	| { kind: 'lift' }
	/** Planned move (direct false) over the hole at rim + PREJUMP_MM. */
	| { kind: 'arrive'; to: Point3 }
	/** delay(arriveSettle) after an arrival. */
	| { kind: 'arriveSettle' }
	/** Direct, straight up over the previous hole. */
	| { kind: 'rise'; over: string; to: Point3 }
	/** Direct, across to over this hole; Z holds or drops, never climbs. */
	| { kind: 'hop'; to: Point3 }
	/** Direct, down to the dispense height. */
	| { kind: 'down'; to: Point3 };

/** The moves into hole `idx` of a trip, ending at its dispense height. Coordinates are tip-neutral (the run adds the tip adjust). */
export function holeApproach(holes: readonly ApproachHole[], idx: number, dispenseDepth: number): ApproachMove[] {
	const h = holes[idx];
	const out: ApproachMove[] = [];
	// Unrounded, as the .py sends tz + well_prejump_height.
	const over: Point3 = { x: h.x, y: h.y, z: h.z + PREJUMP_MM };
	const crossesRow = idx > 0 && h.row !== holes[idx - 1].row;
	if (crossesRow || idx === 0) {
		out.push({ kind: 'lift' }, { kind: 'arrive', to: over }, { kind: 'arriveSettle' });
	} else {
		// Rise straight up first, then hop across (Alejandro, 2026-12-08): Z never climbs while X/Y move,
		// so the tip cannot drag up the hole wall on its way out. Same small height as the .py's hop
		// (hole + prejump); the hop then holds or drops Z, never climbs.
		const prev = holes[idx - 1];
		const riseZ = Math.max(prev.z + PREJUMP_MM, over.z);
		out.push({ kind: 'rise', over: prev.name, to: { x: prev.x, y: prev.y, z: riseZ } }, { kind: 'hop', to: over });
	}
	// well_z_depth = -dispense_depth + z_offset (z_offset = the BIMS global offset, 0 on every BIMS run).
	out.push({ kind: 'down', to: { x: h.x, y: h.y, z: h.z - dispenseDepth } });
	return out;
}

/** The run's arrive settle when no delays are given (the Run tab gives none), seconds. */
export const ARRIVE_SETTLE_S = DELAY_DEFAULTS.arriveSettle;

/** How long a hole's dispense takes in the run: its volume at the cart dispense flow rate, seconds. */
export function dispenseSeconds(volumeUl: number): number {
	return Math.max(0, Number(volumeUl) || 0) / CART_DISPENSE_FLOW_UL_S;
}

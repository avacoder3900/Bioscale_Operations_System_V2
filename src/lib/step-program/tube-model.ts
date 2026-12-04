/**
 * The wax tube's height model (STEP-PROGRAM-1 §6.3) — a verbatim port of
 * protocols/Wax_Filling_GEN7_ArmStage.py's source_height, tube_depth_for and
 * park()'s fallback. services/ot2-step-runner mirrors this file in Python;
 * keep the arithmetic in the same order so both sides give the same floats.
 *
 *   .py                                   here
 *   source_height(v)                      sourceHeight(model, v)
 *   tube_depth_for(source, aspirate)      tubeDepthFor(model, source, aspirate)
 *   park(): tube_depth_for(…) or floor    parkBelowRim(model, source, holding, remainder)
 *
 * THE LEDGER. Every depth is computed from the .py's own bookkeeping, not from
 * what is physically in the tube, because that is what the .py feeds the model:
 *   ledger.source   the .py's `source_volume`: starts at setup.sourceVolume and
 *                   drops only by what is dispensed into a cart (every
 *                   `dispense` step, wax or dry). Drip-backs and blow-outs do
 *                   not change it (the .py never counts them).
 *   ledger.holding  the .py's `holding`: set to the volume of every `aspirate`
 *                   (wax or dry), reset to 0 by `cartOutcome filled` (the .py's
 *                   park_for(cart, source_volume, 0)), `blowOut` and `dropTip`.
 * An aspirate goes to tubeDepthFor(ledger.source, step.volume); a park goes to
 * parkBelowRim(ledger.source, ledger.holding, step.remainder).
 * The program variables `sourceVolume` / `holding` (types.ts) are the PHYSICAL
 * contents and only move with draw:true steps; the live guards use those.
 */
import type { Step, TubeModel } from './types';

export class TubeModelError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'TubeModelError';
	}
}

/** Python's bisect.bisect_left over ascending keys. */
export function bisectLeft(keys: readonly number[], v: number): number {
	let lo = 0;
	let hi = keys.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (keys[mid] < v) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

/**
 * The liquid height above the tube bottom, mm, for `volume` µL — exactly the
 * .py's lookup: bisect_left picks the FIRST key ≥ volume and the line runs from
 * that key to the next one. So between two keys the line is the UPPER segment's,
 * extended backwards (120 µL uses the 150→200 segment), and below the first key
 * the first segment is extended. Past the second-to-last key the .py raises
 * IndexError; so does this (TubeModelError).
 */
export function liquidHeight(table: readonly [number, number][], volume: number): number {
	if (!Number.isFinite(volume)) throw new TubeModelError(`Wax volume ${volume} is not a number`);
	const keys = table.map((r) => r[0]);
	const c = bisectLeft(keys, volume);
	if (c + 1 >= keys.length) throw new TubeModelError(`Wax volume ${volume} µL is past the tube table`);
	const linearRatio = (volume - keys[c]) / (keys[c + 1] - keys[c]);
	const correction = (table[c + 1][1] - table[c][1]) * linearRatio;
	return table[c][1] + correction;
}

/** source_height: deck z of the liquid surface for `volume` µL in the tube. */
export function sourceHeight(model: TubeModel, volume: number): number {
	return model.bottomZ + liquidHeight(model.table, volume);
}

/** The tube floor the tip may reach: bottom + min_tip_clearance, as mm below the rim. */
export function floorBelowRim(model: TubeModel): number {
	return model.rimZ - (model.bottomZ + model.minTipClearance);
}

/**
 * tube_depth_for: how far below the rim the tip end sits to aspirate
 * `aspirateVolume` with `sourceVolume` in the tube — the height model plus the
 * 2 mm cover, clamped to the floor. null when the model says it is past the
 * max depth (the .py's None → "the wax tube is too low").
 */
export function tubeDepthFor(model: TubeModel, sourceVolume: number, aspirateVolume: number): number | null {
	const aspirateEnd = model.rimZ - sourceHeight(model, sourceVolume - aspirateVolume);
	const aspirateCover = model.coverMm;
	if (aspirateEnd + aspirateCover > model.maxDepthBelowRim) return null;
	const tipFloorZ = model.bottomZ + model.minTipClearance;
	let targetBelowRim = aspirateEnd + aspirateCover;
	const targetTipZ = model.rimZ - targetBelowRim;
	if (targetTipZ < tipFloorZ) targetBelowRim = model.rimZ - tipFloorZ;
	return targetBelowRim;
}

/**
 * park(): the aspirate height for what the tip holds (never less than the
 * remainder), or the floor + min_tip_clearance when the model has no answer.
 */
export function parkBelowRim(
	model: TubeModel,
	sourceVolume: number,
	holding: number,
	remainder: number
): { belowRim: number; fallback: boolean } {
	const d = tubeDepthFor(model, sourceVolume, Math.max(holding, remainder));
	if (d === null) return { belowRim: model.rimZ - (model.bottomZ + model.minTipClearance), fallback: true };
	return { belowRim: d, fallback: false };
}

/** The .py's bookkeeping that every depth uses (see the header). */
export interface TubeLedger {
	source: number;
	holding: number;
}

export function startLedger(sourceVolume: number): TubeLedger {
	return { source: sourceVolume, holding: 0 };
}

/** The ledger after a step ran (pure; ifDecision and the rest leave it alone). */
export function ledgerAfter(step: Step, ledger: TubeLedger): TubeLedger {
	switch (step.type) {
		case 'aspirate':
			return { source: ledger.source, holding: step.volume };
		case 'dispense':
			return { source: ledger.source - step.volume, holding: ledger.holding };
		case 'cartOutcome':
			return step.outcome === 'filled' ? { source: ledger.source, holding: 0 } : ledger;
		case 'blowOut':
		case 'dropTip':
			return { source: ledger.source, holding: 0 };
		default:
			return ledger;
	}
}

/** Below-rim depth for an aspirate step, from the ledger. null = too deep. */
export function aspirateBelowRim(model: TubeModel, ledger: TubeLedger, depth: 'tubeModel' | { belowTop: number }, volume: number): number | null {
	if (depth !== 'tubeModel') return depth.belowTop;
	return tubeDepthFor(model, ledger.source, volume);
}

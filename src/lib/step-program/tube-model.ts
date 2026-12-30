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
 *                   `dispense` step). Drip-backs and blow-outs do
 *                   not change it (the .py never counts them).
 *   ledger.holding  the .py's `holding`: set to the volume of every `aspirate`,
 *                   reset to 0 by `cartOutcome filled` (the .py's
 *                   park_for(cart, source_volume, 0)), `blowOut` and `dropTip`.
 * An aspirate goes to tubeDepthFor(ledger.source, step.volume); a park goes to
 * parkBelowRim(ledger.source, ledger.holding, step.remainder).
 * The program variables `sourceVolume` / `holding` (types.ts) are the PHYSICAL
 * contents; the live guards use those.
 *
 * REAGENT (several tubes, 2026-12-10): the ledger keeps one source per tube
 * well (setup.sourceVolumes); a cart dispense drops its `source` tube (the
 * first tube when it names none). A model with lookup 'clamped' is the reagent
 * .py's liquid_height + aspirate_depth_below_rim (clampedDepth): interpolated,
 * clamped to the table's ends, floored at bottom + min_tip_clearance, never
 * refused. services/ot2-step-runner/tube_model.py is its Python twin.
 */
import type { Step, StepProgram, TubeModel } from './types';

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
	if (model.lookup === 'clamped') return clampedDepth(model, sourceVolume, aspirateVolume);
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
 * The reagent .py's liquid_height: the table interpolated, clamped to its ends
 * (the same operations in the same order as the .py, so the same doubles).
 */
export function clampedLiquidHeight(table: readonly [number, number][], volume: number): number {
	if (!Number.isFinite(volume)) throw new TubeModelError(`Volume ${volume} is not a number`);
	const vols = table.map((r) => r[0]);
	const hs = table.map((r) => r[1]);
	if (volume <= vols[0]) return hs[0];
	if (volume >= vols[vols.length - 1]) return hs[hs.length - 1];
	const i = bisectLeft(vols, volume);
	const f = (volume - vols[i - 1]) / (vols[i] - vols[i - 1]);
	return hs[i - 1] + (hs[i] - hs[i - 1]) * f;
}

/**
 * The reagent .py's aspirate_depth_below_rim: cover under the liquid left
 * after the aspirate, never closer than min_tip_clearance to the bottom.
 */
export function clampedDepth(model: TubeModel, sourceVolume: number, aspirateVolume: number): number {
	const target = model.bottomZ + clampedLiquidHeight(model.table, sourceVolume - aspirateVolume) - model.coverMm;
	const floor = model.bottomZ + model.minTipClearance;
	return model.rimZ - Math.max(target, floor);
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

/** The .py's bookkeeping that every depth uses (see the header): one source per tube well. */
export interface TubeLedger {
	sources: Record<string, number>;
	holding: number;
}

type TubeSetup = Pick<StepProgram['setup'], 'sourceVolume' | 'tubeModel' | 'tubeModels' | 'sourceVolumes'>;

/** Every tube model of a program (wax: the one, setup.tubeModel). */
export function tubeModelsOf(setup: TubeSetup): TubeModel[] {
	return setup.tubeModels?.length ? setup.tubeModels : setup.tubeModel ? [setup.tubeModel] : [];
}

/** The model of a tube well, or null when no model covers it. */
export function tubeModelFor(setup: TubeSetup, well: string): TubeModel | null {
	return tubeModelsOf(setup).find((m) => m.well === well) ?? null;
}

export function startLedger(setup: TubeSetup): TubeLedger {
	const sources = setup.sourceVolumes ? { ...setup.sourceVolumes } : { [setup.tubeModel?.well ?? '']: setup.sourceVolume };
	return { sources, holding: 0 };
}

/** A tube's ledger source (0 for a tube the ledger does not know). */
export function ledgerSource(ledger: TubeLedger, well: string): number {
	return ledger.sources[well] ?? 0;
}

/**
 * The ledger after a step ran (pure; ifDecision and the rest leave it alone).
 * defaultWell: the tube a dispense without `source` came from (setup.tubeModel.well).
 */
export function ledgerAfter(step: Step, ledger: TubeLedger, defaultWell: string): TubeLedger {
	switch (step.type) {
		case 'aspirate':
			return { sources: ledger.sources, holding: step.volume };
		case 'dispense': {
			const w = step.source ?? defaultWell;
			return { sources: { ...ledger.sources, [w]: ledgerSource(ledger, w) - step.volume }, holding: ledger.holding };
		}
		case 'cartOutcome':
			return step.outcome === 'filled' ? { sources: ledger.sources, holding: 0 } : ledger;
		case 'blowOut':
		case 'dropTip':
			return { sources: ledger.sources, holding: 0 };
		default:
			return ledger;
	}
}

/** Below-rim depth for an aspirate step, from the ledger (the model's own tube). null = too deep. */
export function aspirateBelowRim(model: TubeModel, ledger: TubeLedger, depth: 'tubeModel' | { belowTop: number }, volume: number): number | null {
	if (depth !== 'tubeModel') return depth.belowTop;
	return tubeDepthFor(model, ledgerSource(ledger, model.well), volume);
}

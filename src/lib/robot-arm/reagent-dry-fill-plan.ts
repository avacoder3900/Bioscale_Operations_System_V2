/**
 * Dry Fill All Wells for the reagent fill (Pipette Size p300, 2026-12-07): the
 * fill of ONE cart by protocols/Reagent_Filling_GEN7_ArmStage.py, step for step,
 * played through the Stage page's Jog run on the tip already on the pipette.
 *
 * The protocol takes a fresh probed tip for each reagent; a Dry Fill moves air
 * only, so it keeps the one tip on throughout and never picks up or drops one.
 * Everything else is the protocol's (and so the typical reagent procedure's):
 *   plan_trips               → trips          (floor((200 − remainder) / volume) wells a trip)
 *   aspirate_depth_below_rim → aspirateBelowRim
 *   aspirate, touch_tip(), drip 0.25 µL back at the top, each well at the dispense
 *   height then back to the pre-jump, 0.25 s, blow out 2.4 mm off the tube bottom.
 *
 * Pure on purpose (no robot, no DB) so it is unit tested and the page only plays it.
 */
import type { DryFillPlan, DryFillStep, DryFillBatch } from './dry-fill-plan';
import { REAGENTS } from './stage-geometry';

/** The standard 24-tube rack in slot 10 (the typical procedure's tube D3 … D6). */
export const REAGENT_DRY_FILL_TUBE = { loadName: 'custom_2ml_24_tube_rack', slot: '10', well: 'D3' } as const;

/** The typical procedure's constants (Reagent_Filling_GEN7.py, standard rack). */
export const REAGENT_RECIPE = {
	tubeRimHeight: 89.0,
	tubeBottomHeight: 48.2,
	aspirateCover: 2.0,
	disposalVolume: 10,
	aspirateRemainder: 1.979,
	maxPerAspiration: 200,
	deadVolume: 50,
	blowOutAboveBottom: 2.4,
	dispenseRate: 0.325,
	wellVolume: 19
} as const;

/** p300_single_gen2 default flow rate at API 2.19 (aspirate = dispense = blow out), µL/s. */
export const P300_DEFAULT_FLOW_UL_S = 92.86;
/** touch_tip() defaults (API 2.19): 1 mm below the top, radius 1.0, 60 mm/s. */
const TOUCH_TIP = { belowRimMm: 1, radius: 1, speed: 60 } as const;
const DRIP_UL = 0.25;
const AFTER_WELL_DELAY_S = 0.25;
const ARRIVE_DELAY_S = 0.3;

/** liquid height above the tube bottom (mm) per volume (µL) — the typical procedure's lookup table. */
const HEIGHTS: [number, number][] = [
	[50, 0.01], [100, 0.02], [150, 0.03], [200, 1.27], [300, 2.41], [400, 4.6],
	[500, 5.8], [750, 9.71], [1000, 13.82], [1500, 22.03], [2000, 28.3], [2250, 31.76]
];

const r3 = (n: number) => Math.round(n * 1000) / 1000;

/** The table, interpolated and clamped to its ends (liquid_height in the .py). */
export function reagentLiquidHeight(volume: number): number {
	if (volume <= HEIGHTS[0][0]) return HEIGHTS[0][1];
	const last = HEIGHTS[HEIGHTS.length - 1];
	if (volume >= last[0]) return last[1];
	let i = 0;
	while (HEIGHTS[i][0] < volume) i++;
	const [v0, h0] = HEIGHTS[i - 1];
	const [v1, h1] = HEIGHTS[i];
	return h0 + (h1 - h0) * ((volume - v0) / (v1 - v0));
}

/** aspirate_depth_below_rim in the .py. */
export function reagentAspirateBelowRim(sourceVolume: number, aspirateVolume: number, minTipClearanceMm: number): number {
	const R = REAGENT_RECIPE;
	const target = R.tubeBottomHeight + reagentLiquidHeight(sourceVolume - aspirateVolume) - R.aspirateCover;
	const floor = R.tubeBottomHeight + minTipClearanceMm;
	return r3(R.tubeRimHeight - Math.max(target, floor));
}

/** plan_trips in the .py: the well count of each trip. */
export function reagentTrips(nWells: number, wellVolume: number): number[] {
	const per = Math.floor((REAGENT_RECIPE.maxPerAspiration - REAGENT_RECIPE.aspirateRemainder) / wellVolume);
	if (per <= 0) throw new Error(`Dry Fill: ${wellVolume} µL per well does not fit one aspiration.`);
	const out: number[] = [];
	for (let left = nWells; left > 0; left -= per) out.push(Math.min(per, left));
	return out;
}

export interface ReagentDryFillInput {
	/** The wells this run fills, lattice order (X1 … V7, only the filled rows). */
	wells: string[];
	/** The reagents this run fills (well_2 … well_5 keys); default all four. */
	reagents?: string[];
	wellVolume: number;
	minTipClearanceMm: number;
	/** The tube's depth from the labware definition (rim to bottom), for the blow-out 2.4 mm off the bottom. */
	tubeDepthMm: number;
}

const columnOf = (name: string) => name.replace(/^[A-Z]+/, '');
const rowOf = (name: string) => name.replace(/\d+$/, '');

export function planReagentDryFill(input: ReagentDryFillInput): DryFillPlan {
	const R = REAGENT_RECIPE;
	const flow = P300_DEFAULT_FLOW_UL_S;
	const chosen = REAGENTS.filter((r) => !input.reagents || input.reagents.includes(r.key));
	if (!chosen.length) throw new Error('Dry Fill: no reagent is on.');
	const steps: DryFillStep[] = [];
	const batches: DryFillBatch[] = [];
	const blowOutBelowRim = r3(input.tubeDepthMm - R.blowOutAboveBottom);
	let cartVolume = 0;
	for (const rg of chosen) {
		const wells = input.wells.filter((w) => columnOf(w) === rg.col);
		if (!wells.length) continue;
		let sourceVolume = R.deadVolume + input.wellVolume * wells.length; // cartridges = 1
		const trips = reagentTrips(wells.length, input.wellVolume);
		let wi = 0;
		trips.forEach((n, ti) => {
			const batch = wells.slice(wi, wi + n);
			const aspirateVolume = r3(n * input.wellVolume + R.disposalVolume + R.aspirateRemainder);
			const belowRim = reagentAspirateBelowRim(sourceVolume, aspirateVolume, input.minTipClearanceMm);
			batches.push({ holes: batch.map((name) => ({ name, volume: input.wellVolume })), aspirateVolume, aspirateBelowRimMm: belowRim });
			const well = rg.tube;
			steps.push({ op: 'lift' }, { op: 'tube', belowRimMm: 0, well }, { op: 'prepare' });
			steps.push({ op: 'tube', belowRimMm: belowRim, well }, { op: 'aspirate', volume: aspirateVolume, flowRate: flow });
			steps.push({ op: 'touchTip', ...TOUCH_TIP, well });
			steps.push({ op: 'tube', belowRimMm: 0, well }, { op: 'dispense', volume: DRIP_UL, flowRate: r3(flow * R.dispenseRate) });
			batch.forEach((name, k) => {
				const crosses = k > 0 && rowOf(name) !== rowOf(batch[k - 1]);
				if (k === 0 || crosses) steps.push({ op: 'lift' }, { op: 'hole', name, at: 'prejump', planned: true }, { op: 'delay', seconds: ARRIVE_DELAY_S });
				else steps.push({ op: 'hole', name, at: 'prejump', planned: false });
				steps.push({ op: 'hole', name, at: 'dispense', planned: false });
				steps.push({ op: 'dispense', volume: input.wellVolume, flowRate: r3(flow * R.dispenseRate) });
				steps.push({ op: 'hole', name, at: 'prejump', planned: false }, { op: 'delay', seconds: AFTER_WELL_DELAY_S });
			});
			sourceVolume -= n * input.wellVolume;
			cartVolume += n * input.wellVolume;
			// leave, then blow_out at source_well.bottom(2.4) — twice when this is the only trip or more follow.
			steps.push({ op: 'lift' }, { op: 'tube', belowRimMm: blowOutBelowRim, well }, { op: 'blowOut', flowRate: flow });
			if (ti + 1 < trips.length || trips.length === 1) steps.push({ op: 'blowOut', flowRate: flow });
			wi += n;
		});
	}
	if (!batches.length) throw new Error('Dry Fill: no wells to fill.');
	steps.push({ op: 'lift' });
	return { kind: 'reagent', batches, steps, cartVolume: r3(cartVolume) };
}

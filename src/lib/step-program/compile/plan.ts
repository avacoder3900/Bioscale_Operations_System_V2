/**
 * The .py's fill planning, ported function by function (pure):
 *   stage_targets → stageTargets (src/lib/robot-arm/stage-geometry.ts, the TS twin)
 *   channel_rows, plan_batches, the volume bookkeeping (cart_volume, source_volume).
 */
import { STAGE_WELL_NAMES, stageTargets, type HoleOffsets, type StageHole } from '$lib/robot-arm/stage-geometry';
import { DEAD_VOLUME_UL, MAX_PER_ASPIRATION_UL } from './constants';

export interface FillHole {
	/** X2 … V8 */
	name: string;
	/** 'X' | 'W' | 'V' */
	row: string;
	/** 4 … 1 */
	gate: 4 | 3 | 2 | 1;
	/** 0-based position in the full 12-hole fill order (stable whatever the channels). */
	index: number;
	/** Tip-neutral rim, deck mm. */
	x: number;
	y: number;
	z: number;
	/** µL this hole gets (its gate's volume). */
	volume: number;
}

export interface Batch {
	holes: FillHole[];
	/** Sum of the holes' volumes (the .py's batch_volume). */
	volume: number;
	/** µL held back in the tip on this trip (aspirated on top of `volume`): the aspirate remainder, less on a two-row trip. */
	remainder: number;
}

/**
 * Two-row trips (Step Program, Alejandro 2026-12-08): the least a two-row trip may hold back in the tip.
 * B07's rows are 8.4 µL, so two rows leave 20 − 16.8 = 3.2 µL; if two rows would leave less than this, one row per trip.
 */
export const MIN_TWO_ROW_REMAINDER_UL = 3;

export interface Channels {
	c: boolean;
	b: boolean;
	a: boolean;
}

export interface GateVolumes {
	g1: number;
	g2: number;
	g3: number;
	g4: number;
}

/** STAGE_ROW_CHANNEL: X ← channel C (row_pattern_0), W ← B (row_pattern_1), V ← A (row_pattern_2). */
const ROW_CHANNEL: Record<string, keyof Channels> = { X: 'c', W: 'b', V: 'a' };
const ROWS = ['X', 'W', 'V'];

/** channel_rows(): the rows this run fills, in fill order; every box off means all three. */
export function channelRows(channels: Channels): string[] {
	const rows = ROWS.filter((r) => !!channels[ROW_CHANNEL[r]]);
	return rows.length ? rows : [...ROWS];
}

export function gateVolume(gate: 4 | 3 | 2 | 1, v: GateVolumes): number {
	return gate === 4 ? v.g4 : gate === 3 ? v.g3 : gate === 2 ? v.g2 : v.g1;
}

/**
 * The targets the run fills, in fill order: stage_targets() of the taught cart
 * (rotation, per-hole corrections in fill order), filtered to the channel rows.
 */
export function fillHoles(
	cart: { x: number; y: number; z: number; rotationDeg: number; holeOffsets: { dx: number; dy: number; dz: number }[] },
	channels: Channels,
	gateVolumes: GateVolumes
): FillHole[] {
	const offsets: HoleOffsets = {};
	STAGE_WELL_NAMES.forEach((name, i) => {
		const o = cart.holeOffsets?.[i];
		if (o) offsets[name] = { dx: Number(o.dx) || 0, dy: Number(o.dy) || 0, dz: Number(o.dz) || 0 };
	});
	const rows = channelRows(channels);
	return stageTargets(cart.x, cart.y, cart.z, cart.rotationDeg, offsets)
		.filter((h: StageHole) => rows.includes(h.name.replace(/\d+$/, '')))
		.map((h) => ({
			name: h.name,
			row: h.name.replace(/\d+$/, ''),
			gate: h.gate,
			index: h.index,
			x: h.x,
			y: h.y,
			z: h.z,
			volume: gateVolume(h.gate, gateVolumes)
		}));
}

/**
 * plan_batches(): batches never cross a row and never exceed the usable volume
 * per trip (maximum_volume_per_aspiration − aspirate_remainder).
 */
export function planBatches(holes: FillHole[], aspirateRemainder: number): Batch[] {
	const available = MAX_PER_ASPIRATION_UL - aspirateRemainder;
	const batches: Batch[] = [];
	let wi = 0;
	while (wi < holes.length) {
		let batchVolume = 0;
		let batchSize = 0;
		for (let i = wi; i < holes.length; i++) {
			const vol = holes[i].volume;
			if (batchVolume + vol > available + 1e-9) break;
			if (batchSize > 0 && holes[i].row !== holes[wi].row) break;
			batchVolume += vol;
			batchSize += 1;
		}
		if (batchSize <= 0) {
			throw new Error(`Hole ${holes[wi].name} Needs More Than ${available} µL Per Aspiration`);
		}
		batches.push({ holes: holes.slice(wi, wi + batchSize), volume: batchVolume, remainder: aspirateRemainder });
		wi += batchSize;
	}
	return batches;
}

/** True when the batch is one whole row of `holes` (not a row split over trips). */
function wholeRow(b: Batch, holes: FillHole[]): boolean {
	const row = b.holes[0].row;
	return b.holes.every((h) => h.row === row) && b.holes.length === holes.filter((h) => h.row === row).length;
}

/**
 * rowsPerTrip 2 (Step Program only): two whole consecutive rows share one trip when they fit with at least
 * MIN_TWO_ROW_REMAINDER_UL held back; that trip holds back min(remainder, 20 − both rows). Anything else stays
 * one row per trip with the full remainder. rowsPerTrip 1 = planBatches (the .py).
 */
export function planTrips(holes: FillHole[], aspirateRemainder: number, rowsPerTrip: 1 | 2): Batch[] {
	const rows = planBatches(holes, aspirateRemainder);
	if (rowsPerTrip === 1) return rows;
	const out: Batch[] = [];
	for (let i = 0; i < rows.length; i++) {
		const a = rows[i];
		const b = rows[i + 1];
		const volume = b ? a.volume + b.volume : 0;
		if (b && wholeRow(a, holes) && wholeRow(b, holes) && volume + MIN_TWO_ROW_REMAINDER_UL <= MAX_PER_ASPIRATION_UL + 1e-9) {
			out.push({ holes: [...a.holes, ...b.holes], volume, remainder: Math.min(aspirateRemainder, Math.round((MAX_PER_ASPIRATION_UL - volume) * 1000) / 1000) });
			i += 1;
		} else out.push(a);
	}
	return out;
}

/** cart_volume: the sum over the holes the run fills. */
export function cartVolume(holes: FillHole[]): number {
	let v = 0;
	for (const h of holes) v += h.volume;
	return v;
}

/** source_volume = dead_volume + cartridges × cart_volume (same float order as the .py). */
export function sourceVolume(carts: number, holes: FillHole[]): number {
	return DEAD_VOLUME_UL + carts * cartVolume(holes);
}

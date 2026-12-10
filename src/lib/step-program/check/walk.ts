/**
 * The OT-2 track walked over EVERY path (STEP-PROGRAM-1 §11 motion, tips and
 * liquid rules). Each program point carries the set of robot states it can be
 * reached in: both branches of every ifDecision are walked and their states
 * united, so a later step is checked against all of them. States differ only in
 * what the decisions changed (volumes, tips), so the set stays small.
 *
 * The probe is walked at its worst: it may take a second tip.
 */
import { HELD_WELL, WAX_PROBE_GEOMETRY, type Point3, type ProbeTipStep, type Step, type StepProgram, type TubeModel } from '../types';
import { aspirateBelowRim, ledgerAfter, ledgerSource, parkBelowRim, startLedger, tubeModelFor, tubeModelsOf, TubeModelError, type TubeLedger } from '../tube-model';
import {
	distXY,
	guardedZoneAt,
	type GuardedZone,
	inBounds,
	maxZoneTop,
	OT2_HOME_XY,
	OT2_TRASH_POINT,
	tipWells,
	topZ,
	wellPoint,
	zoneAtXY
} from '../simulate/geometry';
import { probeExtremes } from '../simulate/probe';
import { CART_CHECK_MAX_AGE_MAX_S, CART_CHECK_MAX_AGE_MIN_S } from '../cart-check';
import { TOUCH_TIP_RADIUS_MAX, TOUCH_TIP_RADIUS_MIN, TOUCH_TIP_SPEED_MAX_MM_S, TOUCH_TIP_SPEED_MIN_MM_S } from '../compile/constants';

export interface WalkState {
	pos: Point3 | null;
	lifted: 'top' | 'safe' | false;
	tip: boolean;
	/** Tips picked up so far, worst case. */
	tips: number;
	/** Physical µL in the tip / in the tube. */
	holding: number;
	source: number;
	ledger: TubeLedger;
	/** The tube the tip last aspirated from (the Safe Stop's 'held'); null before the first aspirate. */
	held: string | null;
	/** µL dispensed into carts. */
	waxOut: number;
	/** Low over the stage after a planned arrival: the hop rules' bookkeeping. */
	stage: {
		arrivalZ: number;
		clearance: number | null;
		lastRow: string | null;
		hop: { stepId: string; z: number } | null;
		hopSinceRow: string | null;
	} | null;
}

export type Report = (rule: string, stepId: string | null, message: string, level?: 'error' | 'warn') => void;

export interface WalkFacts {
	/** OT-2 steps that start or end low in a guarded zone: stage, calibrator, scan (the collision rule). */
	inZone: Map<string, GuardedZone>;
	/** Lifts with toZ, and planned moves that start from a Safe Travel lift. */
	safeTravel: Set<string>;
	/** Every distinct state seen (for the Safe Stop proof), keyed by its class. */
	stopStates: Map<string, WalkState>;
}

const HOP_TOL = 0.001;
/** The .py's dispense_depth maximum: the deepest a tip goes below a cart hole's rim. */
export const STAGE_MAX_BELOW_RIM_MM = 2.5;
/** The reagent .py's dispense_depth maximum (its RTP range -5..3): the deepest below a reagent well's rim. */
export const REAGENT_STAGE_MAX_BELOW_RIM_MM = 3;

/** How far below the lowest rim the stage floor sits for this program's kind. */
export function stageMaxBelowRimOf(program: StepProgram): number {
	return program.meta?.kind === 'arm-reagent-line' ? REAGENT_STAGE_MAX_BELOW_RIM_MM : STAGE_MAX_BELOW_RIM_MM;
}
/** Below a tube's rim the tip stays on the tube's axis within this (x/y offset), mm. */
export const TUBE_MAX_OFF_AXIS_MM = 1.0;
/** Within one row the holes are 6 mm apart; without hole names a longer hop is taken as a row change. */
const HOP_MAX_WITHOUT_NAMES = 8.5;
const r6 = (n: number) => Math.round(n * 1e6) / 1e6;

export function rowOf(hole: string): string {
	return hole.replace(/\d+$/, '');
}

function key(s: WalkState): string {
	return JSON.stringify([
		s.pos && [r6(s.pos.x), r6(s.pos.y), r6(s.pos.z)],
		s.lifted,
		s.tip,
		s.tips,
		r6(s.holding),
		r6(s.source),
		Object.keys(s.ledger.sources).sort().map((w) => [w, r6(s.ledger.sources[w])]),
		r6(s.ledger.holding),
		s.held,
		r6(s.waxOut),
		s.stage && [r6(s.stage.arrivalZ), s.stage.clearance === null ? null : r6(s.stage.clearance), s.stage.lastRow, s.stage.hop?.stepId ?? null, s.stage.hop ? r6(s.stage.hop.z) : null, s.stage.hopSinceRow]
	]);
}

export function dedupe(states: WalkState[]): WalkState[] {
	const m = new Map<string, WalkState>();
	for (const s of states) m.set(key(s), s);
	return [...m.values()];
}

export function initialState(program: StepProgram): WalkState {
	return {
		pos: null,
		lifted: false,
		tip: false,
		tips: 0,
		holding: 0,
		source: program.setup.sourceVolume,
		ledger: startLedger(program.setup),
		held: null,
		waxOut: 0,
		stage: null
	};
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * The lowest point allowed over the stage: the lowest taught hole rim (the
 * cart z + its per-hole dz, as stage_targets rounds them) minus the .py's
 * deepest dispense. From meta.inputs.cart, which no Teach edit changes; null
 * when the program does not carry it.
 */
export function stageFloorOf(program: StepProgram): number | null {
	const cart = program.meta?.inputs?.cart as { z?: unknown; holeOffsets?: { dz?: unknown }[] } | undefined;
	const z = num(cart?.z);
	if (z === null) return null;
	const dzs = (Array.isArray(cart?.holeOffsets) ? cart!.holeOffsets : []).map((o) => num(o?.dz) ?? 0);
	const rims = [z, ...dzs.map((dz) => Math.round((z + dz) * 1000) / 1000)];
	return Math.min(...rims) - stageMaxBelowRimOf(program);
}

/** The scan height (meta.inputs.scanTipEnd.z): nothing goes lower over the scan zone. Null when absent. */
export function scanFloorOf(program: StepProgram): number | null {
	return num((program.meta?.inputs?.scanTipEnd as { z?: unknown } | undefined)?.z);
}

/** Largest probe adjust any probe step allows (the bounds of applyAdjust moves). */
export function maxAdjustOf(program: StepProgram): number {
	let m = 0;
	const visit = (steps: Step[]) => {
		for (const s of steps) {
			if (s.type === 'probeTip' && s.enabled && Number.isFinite(s.maxAdjust)) m = Math.max(m, Math.abs(s.maxAdjust));
			if (s.type === 'ifDecision') {
				visit(s.fill ?? []);
				visit(s.skip ?? []);
			}
		}
	};
	visit(program.tracks.ot2 ?? []);
	return m;
}

export class Ot2Walker {
	readonly facts: WalkFacts = { inZone: new Map(), safeTravel: new Set(), stopStates: new Map() };
	private readonly TOP: number;
	private readonly maxAdj: number;
	private readonly firstTipWell: string | null;
	private readonly liquidMax: number;
	private readonly stageFloor: number | null;
	private readonly scanFloor: number | null;

	constructor(
		private readonly program: StepProgram,
		private readonly report: Report,
		/** false while walking the Safe Stop: no facts recorded. */
		private readonly recordFacts = true
	) {
		this.TOP = topZ(program);
		this.maxAdj = maxAdjustOf(program);
		this.firstTipWell = tipWells(program)[0] ?? null;
		this.liquidMax = Math.min(program.setup.maxPerAspiration, program.setup.tipCapacity);
		this.stageFloor = stageFloorOf(program);
		this.scanFloor = scanFloorOf(program);
	}

	walk(steps: Step[], states: WalkState[]): WalkState[] {
		let cur = dedupe(states);
		for (const s of steps) {
			if (s.type === 'ifDecision') {
				const a = this.walk(s.fill ?? [], cur);
				const b = this.walk(s.skip ?? [], cur);
				cur = dedupe([...a, ...b]);
				continue;
			}
			cur = dedupe(cur.map((st) => this.step(s, st)));
		}
		return cur;
	}

	// ── helpers ──────────────────────────────────────────────────────────────

	private checkPoint(stepId: string, p: Point3) {
		if (!inBounds(this.program, p)) {
			this.report('bounds', stepId, `Point (${p.x.toFixed(2)}, ${p.y.toFixed(2)}, ${p.z.toFixed(2)}) is outside the deck`);
		}
		this.checkDepth(stepId, p);
	}

	/** The depth rule: never lower than the cart allows over the stage, nor below the scan height over the scan zone. */
	private checkDepth(stepId: string, p: Point3) {
		if (!(p.z < this.program.liftedZ)) return;
		const zone = zoneAtXY(this.program, p);
		if (zone === 'stage' && this.stageFloor !== null && p.z < this.stageFloor - 1e-9) {
			this.report('depth', stepId, `Z ${p.z.toFixed(2)} is below ${this.stageFloor.toFixed(2)}, more than ${stageMaxBelowRimOf(this.program)} mm under the lowest hole rim`);
		}
		if (zone === 'scan' && this.scanFloor !== null && p.z < this.scanFloor - 1e-9) {
			this.report('depth', stepId, `Z ${p.z.toFixed(2)} is below the scan height ${this.scanFloor.toFixed(2)}`);
		}
	}

	/**
	 * The depth rule in a rack: in the tube rack the point stays above the well
	 * floor + the tip clearance, within the tube model's max depth below the
	 * rim, and on the tube's axis below the rim; in the tip rack never below a
	 * well's top.
	 */
	private checkWellDepth(stepId: string, role: 'tiprack' | 'tuberack', well: string, p: Point3, offset: Point3) {
		const top = wellPoint(this.program, role, well, 'top', { x: 0, y: 0, z: 0 });
		const bottom = wellPoint(this.program, role, well, 'bottom', { x: 0, y: 0, z: 0 });
		if (!top || !bottom) return;
		if (role === 'tiprack') {
			if (p.z < top.z - 1e-9) this.report('depth', stepId, `Z ${p.z.toFixed(2)} is below the tip rack top ${top.z.toFixed(2)}`);
			return;
		}
		const tm = tubeModelFor(this.program.setup, well) ?? this.program.setup.tubeModel;
		if (tm.lookup === 'clamped') {
			// The reagent .py's own tube (rim 89.0, bottom 48.2) placed under the loaded rack's top: its floor is
			// what aspirate_depth_below_rim never passes. It sits 0.02 mm below the 2 mL rack definition's bottom.
			const floorBelow = tm.rimZ - (tm.bottomZ + tm.minTipClearance);
			if (top.z - p.z > floorBelow + 1e-9) {
				this.report('depth', stepId, `Z ${p.z.toFixed(2)} is below the tube floor + ${tm.minTipClearance} mm (${(top.z - floorBelow).toFixed(2)})`);
			}
		} else {
			const floor = bottom.z + tm.minTipClearance;
			if (p.z < floor - 1e-9) this.report('depth', stepId, `Z ${p.z.toFixed(2)} is below the tube floor + ${tm.minTipClearance} mm (${floor.toFixed(2)})`);
			if (top.z - p.z > tm.maxDepthBelowRim + 1e-9) this.report('depth', stepId, `Z ${p.z.toFixed(2)} is more than ${tm.maxDepthBelowRim} mm below the rim`);
		}
		if (p.z < top.z - 1e-9 && Math.hypot(offset.x, offset.y) > TUBE_MAX_OFF_AXIS_MM + 1e-9) {
			this.report('depth', stepId, `Below the rim the tip stays within ${TUBE_MAX_OFF_AXIS_MM} mm of the tube axis`);
		}
	}

	private checkSpeed(stepId: string, speed: number | undefined) {
		if (speed === undefined) return;
		if (!(Number.isFinite(speed) && speed > 0 && speed <= 400)) this.report('speed', stepId, `Speed ${speed} mm/s is outside 0 to 400`);
	}

	private markZone(stepId: string, p: Point3 | null) {
		if (!this.recordFacts) return;
		const z = guardedZoneAt(this.program, p);
		if (z && !this.facts.inZone.has(stepId)) this.facts.inZone.set(stepId, z);
	}

	private needTip(stepId: string, st: WalkState, what: string) {
		if (!st.tip) this.report('tip.state', stepId, `${what} needs a tip`);
	}

	/** A pending hop that was not followed by a descent must still be at the arrival height. */
	private settleHop(st: WalkState) {
		const h = st.stage?.hop;
		if (st.stage && h) {
			if (h.z < st.stage.arrivalZ - HOP_TOL) this.report('lift-rule', h.stepId, 'Hop is below the arrival height over the cart');
			st.stage.hop = null;
		}
	}

	/** Safe Travel never goes below the program's Y floor (the tip calibrator's Y): that side is the arm's. */
	private yFloor(stepId: string, where: Point3 | null, what: string) {
		const floor = this.program.safeTravelMinY;
		if (floor === undefined) {
			this.report('safe-height', stepId, 'Safe travel needs a Y floor (safeTravelMinY)');
			return;
		}
		if (!Number.isFinite(floor)) this.report('safe-height', stepId, 'Safe travel Y floor is not a number');
		else if (where && where.y < floor - 1e-9) this.report('safe-height', stepId, `${what} at Y ${where.y.toFixed(2)} is below the safe travel Y floor ${floor}`);
	}

	/** A PLANNED move (the engine: up/over/down) to `to`. */
	private planned(stepId: string, st: WalkState, to: Point3, zoneOverride?: string) {
		this.settleHop(st);
		this.checkPoint(stepId, to);
		const from = st.pos;
		const zoneNow = from ? zoneAtXY(this.program, from) : null;
		const zoneTo = zoneOverride ?? zoneAtXY(this.program, to);
		if (!st.lifted) {
			if (!from) this.report('lift-rule', stepId, 'Lift or home before the first move');
			else if (zoneTo !== zoneNow) this.report('lift-rule', stepId, `Lift before moving from ${zoneNow} to ${zoneTo}`);
			else if (zoneTo === 'stage' || zoneTo === 'calibrator') this.report('lift-rule', stepId, `Planned move low over the ${zoneTo}`);
		}
		if (st.lifted === 'safe') {
			if (this.recordFacts) this.facts.safeTravel.add(stepId);
			this.yFloor(stepId, to, 'Move from safe travel height');
		}
		this.markZone(stepId, from);
		this.markZone(stepId, to);
		st.pos = { ...to };
		st.lifted = to.z >= this.program.liftedZ ? 'top' : false;
		st.stage = zoneTo === 'stage' && to.z < this.program.liftedZ
			? { arrivalZ: to.z, clearance: null, lastRow: null, hop: null, hopSinceRow: null }
			: null;
	}

	/** A DIRECT (straight line) move to `to`. */
	private direct(stepId: string, st: WalkState, to: Point3) {
		this.checkPoint(stepId, to);
		const from = st.pos;
		this.markZone(stepId, from);
		this.markZone(stepId, to);
		if (!from) {
			this.report('lift-rule', stepId, 'Position unknown before a direct move');
			st.pos = { ...to };
			st.lifted = false;
			st.stage = null;
			return;
		}
		const lz = this.program.liftedZ;
		const dxy = distXY(from, to);
		const zoneFrom = zoneAtXY(this.program, from);
		const zoneTo = zoneAtXY(this.program, to);
		if (dxy <= 0.01) {
			// vertical
			if (st.stage && to.z < from.z) {
				const h = st.stage.hop;
				if (h) {
					if (st.stage.clearance !== null && h.z - to.z < st.stage.clearance - HOP_TOL) {
						this.report('lift-rule', h.stepId, 'Hop is below the hole height + 5 mm');
					}
					st.stage.hop = null;
				} else if (st.stage.clearance === null) {
					st.stage.clearance = st.stage.arrivalZ - to.z;
				}
			} else if (to.z >= from.z) {
				// rising in place: fine
			}
		} else if (from.z >= lz && to.z >= lz) {
			this.settleHop(st);
			st.stage = null;
		} else if (zoneFrom === 'stage' && zoneTo === 'stage' && st.stage) {
			this.settleHop(st);
			if (st.stage.lastRow === null && dxy > HOP_MAX_WITHOUT_NAMES) {
				this.report('lift-rule', stepId, 'Hop is too long for one row; lift between rows');
			}
			st.stage.hop = { stepId, z: to.z };
			if (!st.stage.hopSinceRow) st.stage.hopSinceRow = stepId;
		} else {
			this.report('lift-rule', stepId, `Direct move from ${zoneFrom} to ${zoneTo} below the lift height`);
			st.stage = null;
		}
		if (st.lifted === 'safe' && dxy > 0.01 && to.z < lz) this.yFloor(stepId, to, 'Direct move at safe travel height');
		st.pos = { ...to };
		st.lifted = to.z >= lz ? 'top' : st.lifted === 'safe' && to.z >= from.z ? 'safe' : false;
	}

	private well(stepId: string, role: 'tiprack' | 'tuberack', well: string, origin: 'top' | 'bottom', offset: Point3): Point3 | null {
		const p = wellPoint(this.program, role, well, origin, offset);
		if (!p) this.report('structure.labware', stepId, `No well ${well} in the ${role === 'tiprack' ? 'tip rack' : 'tube rack'}`);
		return p;
	}

	/** The step's tube model; reports (and returns the first tube's) when the well is not a tube. */
	private tubeOnly(stepId: string, well: string, what: string): TubeModel {
		const su = this.program.setup;
		const m = tubeModelFor(su, well);
		if (m) return m;
		if (tubeModelsOf(su).length > 1) this.report('liquid.where', stepId, `${what} only at a tube (${tubeModelsOf(su).map((t) => t.well).join(', ')})`);
		else this.report('liquid.where', stepId, `${what} only at the wax tube ${su.tubeModel.well}`);
		return su.tubeModel;
	}

	/** 'held' (the Safe Stop's stand-in) = the tube the tip last drew from, else the first tube. */
	private tubeWell(st: WalkState, well: string): string {
		return well === HELD_WELL ? (st.held ?? this.program.setup.tubeModel.well) : well;
	}

	// ── one step ─────────────────────────────────────────────────────────────

	step(s: Step, input: WalkState): WalkState {
		const st: WalkState = { ...input, pos: input.pos && { ...input.pos }, ledger: { sources: { ...input.ledger.sources }, holding: input.ledger.holding }, stage: input.stage && { ...input.stage, hop: input.stage.hop && { ...input.stage.hop } } };
		const p = this.program;
		const id = s.id;
		const firstTube = p.setup.tubeModel?.well ?? '';
		// Any step that starts or ends low over the stage / calibrator counts, motion or not.
		this.markZone(id, input.pos);
		switch (s.type) {
			case 'home':
				this.settleHop(st);
				this.markZone(id, st.pos);
				st.pos = { x: OT2_HOME_XY.x, y: OT2_HOME_XY.y, z: this.TOP };
				st.lifted = 'top';
				st.stage = null;
				break;
			case 'lift': {
				this.settleHop(st);
				this.markZone(id, st.pos);
				if (s.toZ === undefined || !st.pos) {
					if (st.pos) st.pos = { ...st.pos, z: this.TOP };
					st.lifted = 'top';
				} else {
					if (!Number.isFinite(s.toZ)) {
						this.report('safe-height', id, 'Safe travel Z is not a number');
						break;
					}
					const need = maxZoneTop(p) + 10;
					if (s.toZ < need - 1e-9) this.report('safe-height', id, `Safe travel Z ${s.toZ} is below ${need.toFixed(2)} (zone tops + 10 mm)`);
					this.checkPoint(id, { ...st.pos, z: s.toZ });
					this.yFloor(id, st.pos, 'Safe travel lift');
					if (this.recordFacts) this.facts.safeTravel.add(id);
					st.pos = { ...st.pos, z: Math.max(st.pos.z, s.toZ) };
					st.lifted = st.pos.z >= p.liftedZ ? 'top' : 'safe';
				}
				st.stage = null;
				break;
			}
			case 'park': {
				this.needTip(id, st, 'Park');
				let below: number | null = null;
				const tm = tubeModelFor(p.setup, s.well) ?? p.setup.tubeModel;
				try {
					const r = parkBelowRim(tm, ledgerSource(st.ledger, tm.well), st.ledger.holding, s.remainder);
					if (r.fallback) this.report('liquid.depth', id, 'Wax Tube Too Low');
					below = r.belowRim;
				} catch (e) {
					this.report('liquid.depth', id, e instanceof TubeModelError ? e.message : 'Wax Tube Too Low');
				}
				if (!tubeModelFor(p.setup, s.well)) this.report('liquid.where', id, `Park only in the wax tube ${p.setup.tubeModel.well}`);
				const to = this.well(id, 'tuberack', s.well, 'top', { x: 0, y: 0, z: -(below ?? 0) });
				if (to) this.planned(id, st, to);
				break;
			}
			case 'move': {
				this.checkSpeed(id, s.speed);
				const to = s.to;
				if (s.applyAdjust && this.maxAdj > 0) {
					for (const dx of [-this.maxAdj, this.maxAdj]) for (const dy of [-this.maxAdj, this.maxAdj]) this.checkPoint(id, { x: to.x + dx, y: to.y + dy, z: to.z });
				}
				const zones = p.zones.filter((z) => to.x >= z.min.x && to.x <= z.max.x && to.y >= z.min.y && to.y <= z.max.y).map((z) => z.name);
				if (!(zones.includes(s.zone) || (zones.length === 0 && s.zone === 'open'))) {
					this.report('structure.zone', id, `Zone says ${s.zone}, the point is in ${zones.join(', ') || 'open'}`);
				}
				if (s.direct) this.direct(id, st, to);
				else this.planned(id, st, to);
				break;
			}
			case 'moveToWell': {
				this.checkSpeed(id, s.speed);
				const well = s.labware === 'tuberack' ? this.tubeWell(st, s.well) : s.well;
				const to = this.well(id, s.labware, well, s.origin, s.offset);
				if (to) {
					const top = this.well(id, s.labware, well, 'top', { x: 0, y: 0, z: 0 });
					this.checkWellDepth(id, s.labware, well, to, top ? { x: to.x - top.x, y: to.y - top.y, z: to.z - top.z } : s.offset);
					this.planned(id, st, to);
				}
				break;
			}
			case 'pickUpTip': {
				if (st.tip) this.report('tip.state', id, 'A tip is already on');
				const w = s.well === 'next' ? this.firstTipWell : s.well;
				const to = w ? this.well(id, 'tiprack', w, 'top', { x: 0, y: 0, z: 0 }) : null;
				if (!w) this.report('structure.labware', id, 'The tip rack has no wells');
				if (to) this.planned(id, st, to, 'tiprack');
				st.tip = true;
				st.tips += 1;
				break;
			}
			case 'dropTip':
				if (!st.tip) this.report('tip.state', id, 'No tip to drop');
				this.planned(id, st, { ...OT2_TRASH_POINT }, 'trash');
				st.tip = false;
				st.holding = 0;
				st.ledger = ledgerAfter(s, st.ledger, firstTube);
				break;
			case 'aspirate': {
				this.needTip(id, st, 'Aspirate');
				const tm = this.tubeOnly(id, s.well, 'Aspirate');
				if (!(s.volume > 0) || !(s.flowRate > 0)) this.report('structure.values', id, 'Volume and flow rate must be above 0');
				let below: number | null = null;
				try {
					below = aspirateBelowRim(tm, st.ledger, s.depth, s.volume);
				} catch (e) {
					this.report('liquid.depth', id, e instanceof TubeModelError ? e.message : 'Wax Tube Too Low');
					below = 0;
				}
				if (below === null) {
					this.report('liquid.depth', id, 'Wax Tube Too Low');
					below = tm.rimZ - (tm.bottomZ + tm.minTipClearance);
				} else if (s.depth !== 'tubeModel') {
					if (below > tm.maxDepthBelowRim + 1e-9 || tm.rimZ - below < tm.bottomZ + tm.minTipClearance - 1e-9) {
						this.report('liquid.depth', id, 'Wax Tube Too Low');
					}
				}
				if (st.holding + s.volume > this.liquidMax + 1e-9) {
					this.report('liquid.capacity', id, `Tip would hold ${+(st.holding + s.volume).toFixed(3)} µL, over ${this.liquidMax} µL`);
				}
				const top = this.well(id, 'tuberack', s.well, 'top', { x: 0, y: 0, z: 0 });
				const at = this.well(id, 'tuberack', s.well, 'top', { x: 0, y: 0, z: -below });
				if (top && st.pos && zoneAtXY(p, st.pos) !== zoneAtXY(p, top)) this.planned(id, st, top);
				if (at) this.planned(id, st, at);
				st.holding += s.volume;
				st.source -= s.volume;
				st.ledger = ledgerAfter(s, st.ledger, firstTube);
				st.held = s.well;
				break;
			}
			case 'dispense': {
				this.needTip(id, st, 'Dispense');
				if (!(s.volume > 0) || !(s.flowRate > 0)) this.report('structure.values', id, 'Volume and flow rate must be above 0');
				const zone = st.pos ? zoneAtXY(p, st.pos) : null;
				if (zone !== 'stage' && zone !== 'tube') this.report('liquid.where', id, `Dispense only over the cart or at the tube, not ${zone ?? 'an unknown place'}`);
				if (s.volume > st.holding + 1e-9) this.report('liquid.dispense', id, `Dispenses ${s.volume} µL with ${+st.holding.toFixed(3)} µL held`);
				st.holding -= s.volume;
				if (zone === 'stage') st.waxOut += s.volume;
				if (st.stage && s.hole) {
					const row = rowOf(s.hole);
					if (st.stage.lastRow !== null && row !== st.stage.lastRow && st.stage.hopSinceRow) {
						this.report('lift-rule', st.stage.hopSinceRow, `Hop crosses from row ${st.stage.lastRow} to row ${row}; lift between rows`);
					}
					st.stage.lastRow = row;
					st.stage.hopSinceRow = null;
				}
				const from = s.source ?? firstTube;
				const tm = tubeModelFor(p.setup, from);
				if (!tm) this.report('liquid.where', id, `Dispense source ${from} is not a tube`);
				else if (s.source !== undefined && st.held !== null && st.held !== s.source) {
					this.report('liquid.where', id, `Dispenses ${s.source} with ${st.held} in the tip`);
				}
				st.ledger = ledgerAfter(s, st.ledger, firstTube);
				if (tm && ledgerSource(st.ledger, from) < tm.deadVolume - 1e-6) {
					this.report('liquid.source', id, tubeModelsOf(p.setup).length > 1 ? `Tube ${from} would drop below its ${tm.deadVolume} µL dead volume` : `Wax tube would drop below its ${tm.deadVolume} µL dead volume`);
				}
				this.markZone(id, st.pos);
				break;
			}
			case 'dispenseToWell': {
				this.needTip(id, st, 'Dispense');
				this.tubeOnly(id, s.well, 'Drip-back');
				if (!(s.volume > 0) || !(s.flowRate > 0)) this.report('structure.values', id, 'Volume and flow rate must be above 0');
				const to = this.well(id, 'tuberack', s.well, 'top', s.offset);
				if (to) this.checkWellDepth(id, 'tuberack', s.well, to, s.offset);
				if (s.volume > st.holding + 1e-9) this.report('liquid.dispense', id, `Dispenses ${s.volume} µL with ${+st.holding.toFixed(3)} µL held`);
				if (to) this.planned(id, st, to);
				st.holding -= s.volume;
				st.source += s.volume;
				break;
			}
			case 'blowOut': {
				const well = this.tubeWell(st, s.well);
				this.tubeOnly(id, well, 'Blow-out');
				if (!(s.flowRate > 0)) this.report('structure.values', id, 'Flow rate must be above 0');
				if (st.tip && st.holding > 1e-9) {
					const off = s.offset ?? { x: 0, y: 0, z: 0 };
					const to = this.well(id, 'tuberack', well, s.origin ?? 'top', off);
					if (to) {
						const top = this.well(id, 'tuberack', well, 'top', { x: 0, y: 0, z: 0 });
						this.checkWellDepth(id, 'tuberack', well, to, top ? { x: to.x - top.x, y: to.y - top.y, z: to.z - top.z } : off);
						this.planned(id, st, to);
					}
					st.source += st.holding;
					st.holding = 0;
				}
				st.ledger = ledgerAfter(s, st.ledger, firstTube);
				break;
			}
			case 'touchTip': {
				this.needTip(id, st, 'Touch tip');
				if (s.speed !== undefined && !(s.speed >= TOUCH_TIP_SPEED_MIN_MM_S && s.speed <= TOUCH_TIP_SPEED_MAX_MM_S)) {
					this.report('structure.values', id, `Touch tip speed must be ${TOUCH_TIP_SPEED_MIN_MM_S} to ${TOUCH_TIP_SPEED_MAX_MM_S} mm/s`);
				}
				if (s.radius !== undefined && !(s.radius >= TOUCH_TIP_RADIUS_MIN && s.radius <= TOUCH_TIP_RADIUS_MAX)) {
					this.report('structure.values', id, `Touch tip radius must be ${TOUCH_TIP_RADIUS_MIN} to ${TOUCH_TIP_RADIUS_MAX}`);
				}
				this.tubeOnly(id, s.well, 'Touch tip');
				const to = this.well(id, s.labware, s.well, 'top', { x: 0, y: 0, z: s.vOffset });
				if (to) this.checkWellDepth(id, s.labware, s.well, to, { x: 0, y: 0, z: s.vOffset });
				if (to) this.planned(id, st, to);
				break;
			}
			case 'probeTip':
				this.probe(s, st);
				break;
			case 'scanBarcode':
			case 'checkCart':
				if (!(s.timeoutMs > 0)) this.report('structure.values', id, 'Timeout must be above 0');
				if (s.type === 'checkCart' && s.prefetch !== undefined) {
					const age = Number(s.prefetch?.maxAgeS);
					if (!(Number.isInteger(age) && age >= CART_CHECK_MAX_AGE_MIN_S && age <= CART_CHECK_MAX_AGE_MAX_S)) {
						this.report('structure.values', id, `Snapshot max age must be ${CART_CHECK_MAX_AGE_MIN_S} to ${CART_CHECK_MAX_AGE_MAX_S} s`);
					}
				}
				this.markZone(id, st.pos);
				break;
			case 'cartOutcome':
				st.ledger = ledgerAfter(s, st.ledger, firstTube);
				break;
			case 'delay':
				if (!(Number.isFinite(s.seconds) && s.seconds >= 0)) this.report('structure.values', id, 'Delay must be 0 s or more');
				this.markZone(id, st.pos);
				break;
			case 'signal':
			case 'waitFor':
			case 'pausePoint':
			case 'note':
				this.markZone(id, st.pos);
				break;
			default:
				// arm steps on the OT-2 track are reported by structure.track-types
				break;
		}
		this.markZone(id, st.pos);
		if (this.recordFacts) {
			const cls = JSON.stringify([st.tip, st.holding > 1e-9, st.pos ? zoneAtXY(p, st.pos) : null, st.pos ? st.pos.z < p.liftedZ : null, st.lifted]);
			if (!this.facts.stopStates.has(cls)) this.facts.stopStates.set(cls, st);
		}
		return st;
	}

	private probe(s: ProbeTipStep, st: WalkState) {
		const id = s.id;
		if (!s.enabled) return;
		this.needTip(id, st, 'Probe');
		if (!(Number.isFinite(s.maxAdjust) && s.maxAdjust > 0)) this.report('structure.values', id, 'Max adjust must be above 0');
		for (const q of probeExtremes(s)) this.checkPoint(id, q);
		if (this.recordFacts) {
			// The probe works low at the calibrator: in the collision zone only if that is a guarded zone (not since 2026-12-09).
			const z = guardedZoneAt(this.program, { x: s.calibrator.x, y: s.calibrator.y, z: s.calibrator.z });
			if (z) this.facts.inZone.set(id, z);
			// A run stopped mid-probe is low at the calibrator with the tip on.
			const mid: WalkState = { ...st, pos: { x: s.calibrator.x, y: s.calibrator.y, z: s.calibrator.z }, lifted: false, stage: null };
			const cls = JSON.stringify(['probe', mid.tip, mid.holding > 1e-9]);
			if (!this.facts.stopStates.has(cls)) this.facts.stopStates.set(cls, mid);
		}
		this.settleHop(st);
		if (s.retryWithFreshTip) st.tips += 1; // worst case: rejected once, a fresh tip
		const g = s.geometry ?? WAX_PROBE_GEOMETRY;
		st.pos = { x: s.calibrator.x + g.exit.dx, y: s.calibrator.y + g.exit.dy, z: this.TOP };
		st.lifted = 'top';
		st.stage = null;
	}
}

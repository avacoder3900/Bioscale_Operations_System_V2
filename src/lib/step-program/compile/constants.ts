/**
 * Fixed values the Step Program compiler takes from protocols/Wax_Filling_GEN7_ArmStage.py
 * (STEP-PROGRAM-1 §5: "the .py's defaults and constants") and from a real
 * recorded run (§6.7: flow rates are never guessed).
 *
 * Every number here names where it comes from. Change one only together with
 * the .py it mirrors (or a new golden fixture that shows the robot sent another).
 */

// ── Flow rates (µL/s) — from the recording, never guessed ────────────────────
//
// Source: src/lib/step-program/__fixtures__/golden-435a399e-7ec1-4497-bc1f-a213b9835f58.json
// (B07, 2026-11-06, p20_single_gen2 on API 2.19), the robot's own command params:
//   aspirate         seq 72/114  flowRate 7.56   (pipette.aspirate(), default rate)
//   dispenseInPlace  seq 93…147  flowRate 2.457  (pipette.dispense(v, rate=0.325) = 0.325 × 7.56)
//   dispense         seq 77…129  flowRate 3.78   (settle drip-back, rate=0.5 = 0.5 × 7.56)
//   blowout          seq 109/151 flowRate 7.56   (pipette.blow_out(), default rate)
// The newer golden-2ed9b6e5-… (2026-11-19) carries the same four values.

/** pipette.aspirate(volume, location): the p20's default aspirate rate. */
export const ASPIRATE_FLOW_UL_S = 7.56;
/** pipette.dispense(volume, rate=0.325) into a wax hole (dispense_rates in the .py). */
export const CART_DISPENSE_FLOW_UL_S = 2.457;
/** pipette.dispense(.25, source_well.top(), rate=0.5): the settle ritual's drip-back. */
export const DRIP_BACK_FLOW_UL_S = 3.78;
/** pipette.blow_out(location=source_well.top()). */
export const BLOWOUT_FLOW_UL_S = 7.56;

/** pipette.touch_tip(v_offset=-2.3): the params the robot recorded for it (radius 1, speed 60 mm/s). */
export const TOUCH_TIP_RADIUS = 1;
export const TOUCH_TIP_SPEED_MM_S = 60;
/** Touch Tip settings bounds (CompileOptions touchTipSpeed / touchTipRadius). The OT-2 refuses a touch_tip speed outside 1–80 mm/s. */
export const TOUCH_TIP_SPEED_MIN_MM_S = 1;
export const TOUCH_TIP_SPEED_MAX_MM_S = 80;
/** radius is a fraction of the well's radius (1 = the wall); more than 1 drives the tip into the wall. */
export const TOUCH_TIP_RADIUS_MIN = 0.1;
export const TOUCH_TIP_RADIUS_MAX = 1;

/** Runner lookahead (OT-2 commands queued ahead) when none is given: 3 since 2026-12-08 (was 1). Bounds 1–8. */
export const LOOKAHEAD_DEFAULT = 3;

// ── The .py's constants ──────────────────────────────────────────────────────

/** maximum_volume_per_aspiration */
export const MAX_PER_ASPIRATION_UL = 20;
/** pipette_tip_capacity */
export const TIP_CAPACITY_UL = 21;
/** dead_volume (source_volume = dead_volume + cartridges × cart_volume) */
export const DEAD_VOLUME_UL = 50;
/** well_prejump_height: the hop height over a hole. */
export const PREJUMP_MM = 5;
/** settle_after_aspirate: move_to(top(-2.3)), touch_tip(v_offset=-2.3), dispense(.25 … rate=0.5). */
export const SETTLE_BELOW_TOP_MM = 2.3;
export const TOUCH_TIP_V_OFFSET_MM = -2.3;
export const DRIP_BACK_UL = 0.25;
/** tube_depth_for: aspirate_cover. */
export const ASPIRATE_COVER_MM = 2;
/** max_aspirate_depth = 50 + aspirating_z_height_tweak (.25). */
export const MAX_ASPIRATE_DEPTH_MM = 50.25;
/** The .py's lookup_table_2mL (µL → liquid height above the bottom, mm), in key order. */
export const TUBE_TABLE_2ML: [number, number][] = [
	[50, 3.8],
	[100, 4.15],
	[150, 5.65],
	[200, 6.57],
	[300, 7.71],
	[400, 9.9],
	[500, 11.1],
	[750, 15.01],
	[1000, 19.12],
	[1500, 26.33],
	[2000, 33.6],
	[2250, 37.06]
];
/** MIN_TAUGHT_MM: a taught coordinate below this is "never taught". Also go_to_scan_position's floor. */
export const MIN_TAUGHT_MM = 1.0;
/** tube_locations['wax'] */
export const WAX_WELL = 'A3';
/** Fixed deck slots the .py loads its racks into. */
export const TUBERACK_SLOT = '10';
export const TIPRACK_SLOT = '11';
export const TRASH_SLOT = '12';
/** load_instrument('p20_single_gen2', mount='right'). */
export const PIPETTE = { name: 'p20_single_gen2', mount: 'right' } as const;

/**
 * The run-time parameter ranges the .py declares (add_parameters). The robot
 * refuses a protocol run whose values fall outside them; a Step Program sends
 * raw coordinates instead, so the compiler refuses the same values itself.
 */
export const RTP_RANGES = {
	cartXY: [0, 400],
	cartZ: [0, 250],
	rotationDeg: [-360, 360],
	scanXY: [0, 400],
	scanZ: [0, 250],
	holeOffset: [-5, 5],
	maxTipAdjust: [0.3, 12],
	minTipClearance: [0.3, 5],
	gateVolume: [0.1, 20],
	aspirateRemainder: [0, 18],
	dispenseDepth: [-2, 2.5],
	calXY: [0, 400],
	calZ: [0, 200],
	rackOffset: [-10, 10]
} as const satisfies Record<string, readonly [number, number]>;

// ── Defaults the protocol mode uses today ────────────────────────────────────

/** Delay keys (spec §6.5) and their defaults, seconds: protocol.delay(…) in arrive / aspirate_batch / settle_after_aspirate. */
export const DELAY_DEFAULTS = {
	arriveSettle: 0.3,
	afterAspirate: 2,
	settle: 3
} as const;
export type DelayKey = keyof typeof DELAY_DEFAULTS;

/** SCAN_READ_WINDOW_S in arm-wax-fill.ts (the gantry scanner's read window). */
export const SCAN_TIMEOUT_MS = 5000;
/** How long the runner waits for BIMS's cart check before applying `offline`. */
export const CHECK_CART_TIMEOUT_MS = 15000;
/** ARRIVAL_TOL_STEPS in robot-arm-animation.ts (the protocol mode's checkArrival). */
export const ARRIVAL_TOLERANCE_STEPS = 150;
/** The arm Pi over the USB cable (ARM_PI_URLS in the .py). */
export const ARM_PI_URL = 'http://169.254.42.1:8000';
/** Spec §7.4 default. */
export const ARM_LINK_LOST_MS = 3000;

// ── Deck geometry (OT-2 standard deck) ───────────────────────────────────────

/** Slot origins (front-left corner) on the OT-2 deck, mm. */
export function slotOrigin(slot: string): { x: number; y: number; z: number } {
	const n = Number(slot);
	if (!Number.isInteger(n) || n < 1 || n > 12) throw new Error(`Unknown Deck Slot ${slot}`);
	return { x: ((n - 1) % 3) * 132.5, y: Math.floor((n - 1) / 3) * 90.5, z: 0 };
}
/** A slot's footprint, mm. */
export const SLOT_SIZE = { x: 127.76, y: 85.48 } as const;
/** opentrons_1_trash_1100ml_fixed height (the fixed trash in slot 12). */
export const FIXED_TRASH_HEIGHT_MM = 82;

/**
 * Deck reach the checker enforces. The gantry's reach on an OT-2 (x 0–418,
 * y 0–357 covering slots 1–12, tip end at most ~200 above the deck).
 */
export const DECK_BOUNDS = { min: { x: 0, y: 0, z: 0 }, max: { x: 418, y: 357, z: 200 } } as const;

/**
 * liftedZ: the tip-end height at or above which the gantry counts as lifted
 * clear of the stage and the calibrator. A Z-only home with the p20 and a 38 mm
 * tip puts the tip end at about 160 mm (the nozzle reaches the taught scan
 * height 167.75 but the tip end does not: 2026-10-30), so 150 is under the
 * home height with margin and above every point the program travels to low.
 * Too high would only refuse arm plays (safe); too low would let the arm move
 * over a low tip, so it is not derived from the program.
 */
export const LIFTED_Z_MM = 150;
/** Margins around the zone boxes, mm. */
export const ZONE_MARGIN_MM = 2;
/** The checker's rule: safeTravelZ ≥ every zone top + this. */
export const SAFE_TRAVEL_CLEARANCE_MM = 10;

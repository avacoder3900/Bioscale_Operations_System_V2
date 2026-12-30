/**
 * Step Program compiler (STEP-PROGRAM-1 §6): today's calibration + settings →
 * a StepProgram that moves the OT-2 exactly as protocols/Wax_Filling_GEN7_ArmStage.py
 * does (minus the BIMS handshake), with the arm's plays on a second track.
 *
 * CONTRACT: CompileInputs is built by the server (src/lib/server/step-program)
 * from the database; compileArmWaxLine is pure (no I/O, no Date.now — the
 * caller passes compiledAt).
 */
import type { ResolvedKeyframe } from '$lib/robot-arm/animation';
import type { CompileOptions, Point3, StepProgram } from '../types';
import { compileImpl } from './arm-wax-line';
import { compileReagentImpl } from './arm-reagent-line';

export const COMPILER_VERSION = 'step-compiler/0.1.0';

export interface ArmAnimationInput {
	kind: 'move_set' | 'sequence';
	id: string;
	name: string;
	/** Already resolved (pose positions + offsets; a sequence's move sets concatenated in order). */
	keyframes: ResolvedKeyframe[];
	/** This animation's own frame rate (its move set's rateHz); omitted = arm.rateHz, then the default. */
	rateHz?: number;
}

export interface CompileInputs {
	robot: { id: string; name: string; slot: string };
	/** ArmWaxFillCalibration */
	cart: { x: number; y: number; z: number; rotationDeg: number; holeOffsets: { dx: number; dy: number; dz: number }[] };
	scan: Point3;
	dispenseDepth: number;
	/** ArmWaxFillSettings.channels (all false = all three, like the .py). */
	channels: { c: boolean; b: boolean; a: boolean };
	/** µL per gate, ArmWaxFillSettings.gateVolumes */
	gateVolumes: { g1: number; g2: number; g3: number; g4: number };
	/** TipCalibratorFixture (robot row) */
	calibrator: { x: number; y: number; zCal: number; maxTipAdjust: number; minTipClearance: number };
	useTipCalibration: boolean;
	/** The .py's aspirate_remainder default unless BIMS stores one. */
	aspirateRemainder: number;
	/** Shared labware definitions + this robot's arm-line rack offsets. */
	tiprack: { loadName: string; definition: unknown; offset: Point3 };
	tuberack: { loadName: string; definition: unknown; offset: Point3 };
	tip: { firstTipIndex: number; exact: boolean; refilled: boolean };
	/** Arm animations from ArmWaxFillSettings (grab / withdraw / fail). fail null is refused: "Fail Animation Required" (spec §14.7). */
	arm: { grab: ArmAnimationInput; withdraw: ArmAnimationInput; fail: ArmAnimationInput | null; rateHz?: number };
	/** Provenance shown on the Teach page: field → "arm_wax_fill_calibrations.cartLocation.x" etc. */
	sources: Record<string, string>;
}

/**
 * The reagent fill's inputs (protocols/Reagent_Filling_GEN7_ArmStage.py). The
 * reagents and the volume per well are the .py's defaults (all four, 19 µL),
 * fixed in the compiler.
 */
export interface ReagentCompileInputs {
	robot: { id: string; name: string; slot: string };
	/** The reagent cart location (ArmWaxFillCalibration.reagent.cartLocation, taught with the p300) and the 12 per-well corrections in lattice order X1 … V7. */
	cart: { x: number; y: number; z: number; rotationDeg: number; holeOffsets: { dx: number; dy: number; dz: number }[] };
	scan: Point3;
	/** dispense_depth (-5 … 3; -2 = 2 mm above the rim). */
	dispenseDepth: number;
	/** ArmWaxFillSettings.channels (all false = all three, like the .py). */
	channels: { c: boolean; b: boolean; a: boolean };
	/** TipCalibratorFixture (robot row) with the reagent z_cal. */
	calibrator: { x: number; y: number; zCal: number; maxTipAdjust: number; minTipClearance: number };
	useTipCalibration: boolean;
	/** The 200 µL tip rack and the 24-tube rack + this robot's rack offsets. */
	tiprack: { loadName: string; definition: unknown; offset: Point3 };
	tuberack: { loadName: string; definition: unknown; offset: Point3 };
	tip: { firstTipIndex: number; exact: boolean; refilled: boolean };
	arm: { grab: ArmAnimationInput; withdraw: ArmAnimationInput; fail: ArmAnimationInput | null; rateHz?: number };
	sources: Record<string, string>;
}

export interface CompileContext {
	compiledAt: string;
	compiledBy: string;
	name: string;
}

export function compileArmWaxLine(
	inputs: CompileInputs,
	options: CompileOptions,
	ctx: CompileContext
): StepProgram {
	// The body lives in ./arm-wax-line.ts (this file is the frozen contract).
	return compileImpl(inputs, options, ctx, COMPILER_VERSION);
}

/** The reagent fill (STEP-PROGRAM-1 §14.24), same compiler version line as wax. */
export function compileArmReagentLine(
	inputs: ReagentCompileInputs,
	options: CompileOptions,
	ctx: CompileContext
): StepProgram {
	return compileReagentImpl(inputs, options, ctx, COMPILER_VERSION);
}

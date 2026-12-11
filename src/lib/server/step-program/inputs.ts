/**
 * CompileInputs from BIMS (STEP-PROGRAM-1 §5): exactly the values the Protocol
 * mode sends the stage .py today, resolved through the same helpers.
 *
 *   cart / rotation / hole offsets / dispense depth / scan   getCalibration (arm-wax-fill loopRunForm)
 *   channels, gate volumes, animations                        getSettings (arm-wax-fill)
 *   calibrator x/y/zCal, maxTipAdjust, minTipClearance         calibrationRtpValues (opentrons/calibration-rtps),
 *                                                              robot-keyed like an arm loop (no deck)
 *   rack load names / definitions / offsets                   rackLoadNamesFor + resolveLabwareForRobot +
 *                                                              rackOffsetRtpValues on the ARM line (else the
 *                                                              normal line's row; none = refused, see resolveRacks)
 *   first tip index, exact                                    bimsNextTipIndex (opentrons/run-lifecycle-records)
 *   aspirate remainder                                        the .py default (BIMS stores none)
 *
 * Every helper receives the stage .py's parameter schema (py-defaults.ts), so a
 * value is clamped and defaulted the way it would be for that protocol.
 * Readiness rules mirror arm-wax-fill readiness() for the stage protocol; a
 * failure is a StepProgramError(409) with a short Title Case reason.
 */
import { getCalibration, getSettings, type AnimationRef } from '$lib/server/arm-wax-fill';
import { setForRobot, type RobotArmSetLike } from '$lib/server/robot-arm-set';
import { calibrationRtpValues } from '$lib/server/opentrons/calibration-rtps';
import { bimsNextTipIndex, rackLineForSchema, rackLoadNamesFor } from '$lib/server/opentrons/run-lifecycle-records';
import { findRackOffset, rackOffsetRtpValues, RACK_RTP, type RackLine, type RackSlot } from '$lib/server/services/deck-calibration/rack-offsets';
import { loadCalibratorFixture } from '$lib/server/services/deck-calibration/tip-calibrator';
import { resolveLabwareForRobot } from '$lib/server/opentrons/maintenance-records';
import { resolveMoveSet, resolveSequence } from '$lib/server/robot-arm-animation';
import { DEFAULT_RATE_HZ } from '$lib/robot-arm/animation';
import { GATES, MAX_PER_ASPIRATION_UL } from '$lib/robot-arm/gate-volumes';
import { REAGENT_WELL_NAMES } from '$lib/robot-arm/stage-geometry';
import type { ArmAnimationInput, CompileInputs, ReagentCompileInputs } from '$lib/step-program/compile';
import type { CompileOptions, Point3 } from '$lib/step-program/types';
import { REAGENT_STAGE_PY_DECLARED, REAGENT_STAGE_PY_SCHEMA, STAGE_PY_DECLARED, STAGE_PY_SCHEMA, pyDefault, type PyParamDef } from './py-defaults';
import { robotSlot } from './devices';
import { StepProgramError } from './service';

const refuse = (msg: string): never => {
	throw new StepProgramError(409, msg);
};

const numOr = (v: unknown, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);

/**
 * The frame rate an animation plays at in Protocol mode (STEP-PROGRAM-1 §14.13):
 * a move set at its own rateHz (playMoveSet), a sequence at the default
 * (playSequence renders every sequence at DEFAULT_RATE_HZ).
 */
export function animationRateHz(kind: AnimationRef['kind'], summary: unknown): number {
	if (kind !== 'move_set') return DEFAULT_RATE_HZ;
	const r = numOr((summary as { rateHz?: unknown } | null)?.rateHz, DEFAULT_RATE_HZ);
	return r > 0 ? r : DEFAULT_RATE_HZ;
}

/**
 * One animation of ArmWaxFillSettings, resolved, with its own rateHz filled.
 * `set`: the run's Robot Arm Set (its robot's Set), whose Teach library it is
 * read from; null (a robot in no Set) or left out reads every Set's, as before Sets.
 */
export async function resolveAnimation(ref: AnimationRef | null, what: string, set?: RobotArmSetLike | null): Promise<ArmAnimationInput & { rateHz: number }> {
	if (!ref) return refuse(`${what} Animation Not Chosen`);
	let r;
	try {
		r = ref.kind === 'sequence' ? await resolveSequence(ref.id, set) : await resolveMoveSet(ref.id, set);
	} catch (e) {
		return refuse(`${what} Animation Not Found: ${e instanceof Error ? e.message : String(e)}`);
	}
	if (r.summary.archived) refuse(`${what} Animation Archived`);
	if (!r.keyframes.some((k) => !k.fire)) refuse(`${what} Animation Has No Poses`);
	return { kind: ref.kind, id: ref.id, name: r.summary.name, keyframes: r.keyframes, rateHz: animationRateHz(ref.kind, r.summary) };
}

type ArmAnimations = { grab: ArmAnimationInput & { rateHz: number }; withdraw: ArmAnimationInput & { rateHz: number }; fail: (ArmAnimationInput & { rateHz: number }) | null };

/** The grab / withdraw / fail animations of ArmWaxFillSettings, shared by both fills. */
async function resolveArmAnimations(settings: Awaited<ReturnType<typeof getSettings>>, set: RobotArmSetLike | null): Promise<ArmAnimations & { rateSource: string }> {
	const [grab, withdraw] = [await resolveAnimation(settings.grabAnimation, 'Grab', set), await resolveAnimation(settings.withdrawAnimation, 'Withdraw', set)];
	const fail = settings.failAnimation ? await resolveAnimation(settings.failAnimation, 'Fail', set) : null;
	const rateOf = (a: ArmAnimationInput & { rateHz: number }) => `${a.name} ${a.rateHz} Hz (${a.kind === 'move_set' ? 'move set rateHz' : 'sequence, default rate'})`;
	const rateSource = `per animation: grab ${rateOf(grab)}; withdraw ${rateOf(withdraw)}${fail ? `; fail ${rateOf(fail)}` : ''}; arm.rateHz = the grab's`;
	return { grab, withdraw, fail, rateSource };
}

type RackInput = { loadName: string; definition: unknown; offset: Point3 };

/**
 * The tube rack (slot 10) and tip rack (slot 11) a stage .py loads: its load
 * names, the definitions (this robot's arm-line pin, else the shared row) and
 * this robot's offsets on the rack line the .py reads (the ARM line for both stage .py files).
 *
 * Offset lookup per rack (2026-12-10), nothing written:
 *   1. this robot's arm_line_labware_offsets row for the rack → that vector (as before);
 *   2. else its robot_labware_offsets row (the normal fill's CALIB-5 offset, same
 *      load name, definition URI and slot; the arm rows were first seeded as a copy of it) → that vector;
 *   3. else refuse "Tube Rack Position Not Taught" / "Tip Rack Position Not Taught".
 * Either vector is clamped to the .py's declared RTP range, as rackOffsetRtpValues does.
 */
async function resolveRacks(
	robotId: string,
	kind: 'wax' | 'reagent',
	schema: PyParamDef[],
	declared: ReadonlySet<string>
): Promise<{ tuberack: RackInput; tiprack: RackInput; offsetSources: Record<RackSlot, string> }> {
	const loadNames = rackLoadNamesFor(kind, {}, declared);
	const tubeName = loadNames['10'];
	const tipName = loadNames['11'];
	if (!tubeName || !tipName) return refuse('Rack Load Names Unknown');
	const line = rackLineForSchema(declared);
	// Definitions first: a missing definition says so, rather than reading as an untaught rack.
	const definitionOf = async (loadName: string): Promise<unknown> => {
		try {
			return (await resolveLabwareForRobot(loadName, { robotId, rackLine: 'arm' })).definition; // ARM-LINE-PIN: this robot's frozen copy when it has one
		} catch (e) {
			return refuse(`Labware Definition Missing: ${loadName}`);
		}
	};
	const [tubeDef, tipDef] = await Promise.all([definitionOf(tubeName), definitionOf(tipName)]);
	const offsetLookup = async (slotName: RackSlot, loadName: string) => {
		const own = await findRackOffset(robotId, loadName, line);
		if (own) return { row: own, from: line };
		const normal = line === 'arm' ? await findRackOffset(robotId, loadName, 'standard') : null;
		if (normal) return { row: normal, from: 'standard' as const };
		return refuse(`${slotName === '10' ? 'Tube' : 'Tip'} Rack Position Not Taught`);
	};
	const [tubeRow, tipRow] = [await offsetLookup('10', tubeName), await offsetLookup('11', tipName)];
	const rack = await rackOffsetRtpValues(robotId, schema, loadNames, line);
	const byName = new Map(schema.map((p) => [p.variableName, p]));
	const clamp = (name: string, v: number) => {
		const spec = byName.get(name);
		if (!spec) return 0; // an undeclared RTP: the .py never applies it, rackOffsetRtpValues sends nothing
		if (Number.isFinite(Number(spec.max))) v = Math.min(v, Number(spec.max));
		if (Number.isFinite(Number(spec.min))) v = Math.max(v, Number(spec.min));
		return v;
	};
	const offsetOf = (slotName: RackSlot, found: { row: { vector: Point3 }; from: RackLine }): Point3 => {
		const n = RACK_RTP[slotName];
		// This line's own row: exactly what rackOffsetRtpValues sends. The normal line's: its vector, clamped the same way.
		if (found.from === line) return { x: numOr(rack.rtp[n.x], 0), y: numOr(rack.rtp[n.y], 0), z: numOr(rack.rtp[n.z], 0) };
		return { x: clamp(n.x, found.row.vector.x), y: clamp(n.y, found.row.vector.y), z: clamp(n.z, found.row.vector.z) };
	};
	const sourceOf = (slotName: RackSlot, found: { from: RackLine }) =>
		found.from === line
			? `${line === 'arm' ? 'arm_line_labware_offsets' : 'robot_labware_offsets'} slot ${slotName}`
			: `robot_labware_offsets slot ${slotName} (from the normal fill's offset; no arm-line row)`;
	return {
		tuberack: { loadName: tubeName, definition: tubeDef, offset: offsetOf('10', tubeRow) },
		tiprack: { loadName: tipName, definition: tipDef, offset: offsetOf('11', tipRow) },
		offsetSources: { '10': sourceOf('10', tubeRow), '11': sourceOf('11', tipRow) }
	};
}

/**
 * Resolve everything the compiler reads for one robot. `robot` is the
 * OpentronsRobot document. tip.refilled is always false here: a program is
 * compiled ahead of the run; Tiprack Refilled is chosen at Start and travels in
 * the runner's assignment.
 */
export async function resolveCompileInputs(robot: { _id: string; name?: string; bridgeDeviceId?: string }, options: CompileOptions): Promise<CompileInputs> {
	const robotId = String(robot._id);
	const slot = robotSlot(robot);
	if (!slot) refuse('Robot Has No Slot Name');

	// The Setup of the robot's Set ('default' for Set 1 and for a robot in no Set).
	const set = await setForRobot(robotId);
	const settings = await getSettings(set);
	if (settings.robotId !== robotId) refuse('Robot Is Not The Arm Line Robot');
	if (!settings.channels.a && !settings.channels.b && !settings.channels.c) refuse('No Channel Selected');

	const calibration = await getCalibration(robotId);
	const cl = calibration?.cartLocation ?? null;
	if (!calibration || !cl) return refuse('Cart Location Not Taught');
	if (!cl.tipAdjust) refuse('Cart Location Taught Without A Probed Tip');
	if (/p300/i.test(calibration.pipetteName ?? '')) refuse('Cart Location Taught With The p300');
	if (!calibration.dispenseDepth) return refuse('Dispense Depth Not Taught');
	if (!calibration.scanPosition) return refuse('Scan Position Not Taught');
	if (!calibration.holes || calibration.holes.length !== 12) return refuse('Stage Holes Not Laid Out');

	// The .py's aspirate_remainder default (the arm line never sends one).
	const aspirateRemainder = pyDefault('aspirate_remainder');
	if (options.fluid === 'wax') {
		const usable = Math.round((MAX_PER_ASPIRATION_UL - aspirateRemainder) * 100) / 100;
		const big = GATES.find((g) => settings.gateVolumes[g.key] > usable + 1e-9);
		if (big) refuse(`${big.label} Volume Over ${usable} µL`);
	}

	// Calibrator: the same lookup and guards as a protocol-mode arm loop run (robot-keyed, no deck).
	const cal = await calibrationRtpValues(robotId, 'wax-filling', STAGE_PY_SCHEMA, {});
	const fixture = await loadCalibratorFixture(robotId, {});
	const calibrator = {
		x: numOr(cal['cal_x'], pyDefault('cal_x')),
		y: numOr(cal['cal_y'], pyDefault('cal_y')),
		zCal: numOr(cal['z_cal'], pyDefault('z_cal')),
		maxTipAdjust: numOr(cal['max_tip_adjust'], pyDefault('max_tip_adjust')),
		minTipClearance: numOr(cal['min_tip_clearance'], pyDefault('min_tip_clearance'))
	};
	// Hard-coded true today (calibration-rtps forces it): the cart is taught tip-neutral.
	const useTipCalibration = cal['use_tip_calibration'] !== false;

	// Racks: the stage .py's load names, the definitions (this robot's arm-line pin, else the shared row), this robot's ARM-line offsets.
	const { tuberack, tiprack, offsetSources } = await resolveRacks(robotId, 'wax', STAGE_PY_SCHEMA, STAGE_PY_DECLARED);
	const tubeName = tuberack.loadName;
	const tipName = tiprack.loadName;

	// First tip: the BIMS tip cursor, exactly as a protocol-mode start sends bims_next_tip_index.
	const tip = await bimsNextTipIndex(robotId, tipName, false);

	const { grab, withdraw, fail, rateSource } = await resolveArmAnimations(settings, set);

	const holes = [...calibration.holes].sort((a, b) => a.index - b.index);
	const sources: Record<string, string> = {
		cart: `arm_wax_fill_calibrations.cartLocation (${robotId})`,
		rotationDeg: 'arm_wax_fill_calibrations.stageRotationDeg',
		holeOffsets: 'arm_wax_fill_calibrations.holeOffsets',
		dispenseDepth: 'arm_wax_fill_calibrations.dispenseDepth.mm',
		scan: 'arm_wax_fill_calibrations.scanPosition',
		channels: 'arm_wax_fill_settings.channels',
		gateVolumes: 'arm_wax_fill_settings.gateVolumes',
		calibrator: `tip_calibrator_fixtures (${fixture.source}) via calibrationRtpValues`,
		useTipCalibration: 'calibrationRtpValues (always true)',
		aspirateRemainder: 'Wax_Filling_GEN7_ArmStage.py aspirate_remainder default',
		tiprack: `arm_line_labware_pins (else labware_definitions) ${tipName} + ${offsetSources['11']}`,
		tuberack: `arm_line_labware_pins (else labware_definitions) ${tubeName} + ${offsetSources['10']}`,
		tip: 'bimsNextTipIndex (BIMS tip cursor)',
		arm: 'arm_wax_fill_settings grab / withdraw / fail animations',
		rateHz: rateSource
	};

	return {
		robot: { id: robotId, name: String(robot.name ?? robotId), slot: slot! },
		cart: {
			x: cl.x,
			y: cl.y,
			z: cl.z,
			rotationDeg: calibration.stageRotationDeg,
			holeOffsets: holes.map((h) => ({ dx: h.offset.dx, dy: h.offset.dy, dz: h.offset.dz }))
		},
		scan: { x: calibration.scanPosition.x, y: calibration.scanPosition.y, z: calibration.scanPosition.z },
		dispenseDepth: calibration.dispenseDepth.mm,
		channels: { c: settings.channels.c, b: settings.channels.b, a: settings.channels.a },
		gateVolumes: { ...settings.gateVolumes },
		calibrator,
		useTipCalibration,
		aspirateRemainder,
		tiprack,
		tuberack,
		tip: { firstTipIndex: tip.index >= 0 ? tip.index : 0, exact: tip.exact, refilled: false },
		arm: { grab, withdraw, fail, rateHz: grab.rateHz },
		sources
	};
}

/**
 * The reagent fill's inputs (docs/agent/REAGENT-STEP-PROGRAM.md §3.5): exactly
 * what Protocol mode would send Reagent_Filling_GEN7_ArmStage.py, resolved
 * through the same helpers against REAGENT_STAGE_PY_SCHEMA.
 *
 *   first reagent well / dispense depth / well corrections     getCalibration(robot, 'reagent'), the p300 teach
 *   scan / cart rotation                                        getCalibration, shared with the wax fill
 *   channels, grab / withdraw / fail animations                 getSettings (arm-wax-fill), shared with wax
 *   calibrator x/y, zCalReagent, maxTipAdjust                    calibrationRtpValues(…, 'reagent-filling', …), robot-keyed
 *   minTipClearance                                             the reagent .py default (the fixture's wax floor is wax only)
 *   24-tube rack + 200 µL tip rack, definitions and offsets     rackLoadNamesFor('reagent') + resolveLabwareForRobot + ARM-line offsets
 *   first tip index, exact                                      bimsNextTipIndex on the 200 µL rack (the reagent tip cursor)
 *
 * The reagents, the volume per well, the tube models and the source volumes are
 * fixed in the compiler (the .py's defaults); the cart count is options.carts.
 */
export async function resolveReagentCompileInputs(
	robot: { _id: string; name?: string; bridgeDeviceId?: string },
	options: CompileOptions
): Promise<ReagentCompileInputs> {
	if (options.fluid !== 'reagent') refuse('Fluid Must Be Reagent');
	const robotId = String(robot._id);
	const slot = robotSlot(robot);
	if (!slot) refuse('Robot Has No Slot Name');

	// The Setup of the robot's Set ('default' for Set 1 and for a robot in no Set).
	const set = await setForRobot(robotId);
	const settings = await getSettings(set);
	if (settings.robotId !== robotId) refuse('Robot Is Not The Arm Line Robot');
	if (!settings.channels.a && !settings.channels.b && !settings.channels.c) refuse('No Channel Selected');

	const calibration = await getCalibration(robotId, 'reagent');
	const cl = calibration?.cartLocation ?? null;
	if (!calibration || !cl) return refuse('First Reagent Well Not Taught');
	if (calibration.cartLocationDerived) refuse('First Reagent Well Placed From The Wax Hole');
	if (!cl.tipAdjust) refuse('First Reagent Well Taught Without A Probed Tip');
	// reagent.pipetteName, saved since 2026-12-10; a teach saved before then has none and is not refused.
	if (/p20(?!\d)/i.test(calibration.pipetteName ?? '')) refuse('Reagent Cart Location Taught With The p20');
	if (!calibration.dispenseDepth) return refuse('Reagent Dispense Depth Not Taught');
	if (!calibration.scanPosition) return refuse('Scan Position Not Taught');

	const def = (name: string) => pyDefault(name, REAGENT_STAGE_PY_SCHEMA);
	const cal = await calibrationRtpValues(robotId, 'reagent-filling', REAGENT_STAGE_PY_SCHEMA, {});
	const fixture = await loadCalibratorFixture(robotId, {});
	const calibrator = {
		x: numOr(cal['cal_x'], def('cal_x')),
		y: numOr(cal['cal_y'], def('cal_y')),
		zCal: numOr(cal['z_cal'], def('z_cal')),
		maxTipAdjust: numOr(cal['max_tip_adjust'], def('max_tip_adjust')),
		minTipClearance: numOr(cal['min_tip_clearance'], def('min_tip_clearance'))
	};
	const useTipCalibration = cal['use_tip_calibration'] !== false;

	const { tuberack, tiprack, offsetSources } = await resolveRacks(robotId, 'reagent', REAGENT_STAGE_PY_SCHEMA, REAGENT_STAGE_PY_DECLARED);
	const tip = await bimsNextTipIndex(robotId, tiprack.loadName, false);
	const { grab, withdraw, fail, rateSource } = await resolveArmAnimations(settings, set);

	const sources: Record<string, string> = {
		cart: `arm_wax_fill_calibrations.reagent.cartLocation (${robotId})`,
		rotationDeg: 'arm_wax_fill_calibrations.stageRotationDeg',
		holeOffsets: 'arm_wax_fill_calibrations.reagent.holeOffsets',
		dispenseDepth: 'arm_wax_fill_calibrations.reagent.dispenseDepth.mm',
		scan: 'arm_wax_fill_calibrations.scanPosition',
		channels: 'arm_wax_fill_settings.channels',
		calibrator: `tip_calibrator_fixtures (${fixture.source}) zCalReagent via calibrationRtpValues`,
		useTipCalibration: 'calibrationRtpValues (always true)',
		minTipClearance: 'Reagent_Filling_GEN7_ArmStage.py min_tip_clearance default',
		tiprack: `arm_line_labware_pins (else labware_definitions) ${tiprack.loadName} + ${offsetSources['11']}`,
		tuberack: `arm_line_labware_pins (else labware_definitions) ${tuberack.loadName} + ${offsetSources['10']}`,
		tip: 'bimsNextTipIndex (BIMS reagent tip cursor)',
		arm: 'arm_wax_fill_settings grab / withdraw / fail animations',
		rateHz: rateSource
	};

	return {
		robot: { id: robotId, name: String(robot.name ?? robotId), slot: slot! },
		cart: {
			x: cl.x,
			y: cl.y,
			z: cl.z,
			rotationDeg: calibration.stageRotationDeg,
			// Lattice order X1 … V7, the order the compiler reads them in.
			holeOffsets: REAGENT_WELL_NAMES.map((n) => {
				const o = calibration.holeOffsets?.[n];
				return { dx: numOr(o?.dx, 0), dy: numOr(o?.dy, 0), dz: numOr(o?.dz, 0) };
			})
		},
		scan: { x: calibration.scanPosition.x, y: calibration.scanPosition.y, z: calibration.scanPosition.z },
		dispenseDepth: calibration.dispenseDepth.mm,
		channels: { c: settings.channels.c, b: settings.channels.b, a: settings.channels.a },
		calibrator,
		useTipCalibration,
		tiprack,
		tuberack,
		tip: { firstTipIndex: tip.index >= 0 ? tip.index : 0, exact: tip.exact, refilled: false },
		arm: { grab, withdraw, fail, rateHz: grab.rateHz },
		sources
	};
}

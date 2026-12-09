/**
 * CompileInputs from BIMS (STEP-PROGRAM-1 §5): exactly the values the Protocol
 * mode sends the stage .py today, resolved through the same helpers.
 *
 *   cart / rotation / hole offsets / dispense depth / scan   getCalibration (arm-wax-fill loopRunForm)
 *   channels, gate volumes, animations                        getSettings (arm-wax-fill)
 *   calibrator x/y/zCal, maxTipAdjust, minTipClearance         calibrationRtpValues (opentrons/calibration-rtps),
 *                                                              robot-keyed like an arm loop (no deck)
 *   rack load names / definitions / offsets                   rackLoadNamesFor + resolveLabwareForRobot +
 *                                                              rackOffsetRtpValues on the ARM line
 *   first tip index, exact                                    bimsNextTipIndex (opentrons/run-lifecycle-records)
 *   aspirate remainder                                        the .py default (BIMS stores none)
 *
 * Every helper receives the stage .py's parameter schema (py-defaults.ts), so a
 * value is clamped and defaulted the way it would be for that protocol.
 * Readiness rules mirror arm-wax-fill readiness() for the stage protocol; a
 * failure is a StepProgramError(409) with a short Title Case reason.
 */
import { getCalibration, getSettings, type AnimationRef } from '$lib/server/arm-wax-fill';
import { calibrationRtpValues } from '$lib/server/opentrons/calibration-rtps';
import { bimsNextTipIndex, rackLineForSchema, rackLoadNamesFor } from '$lib/server/opentrons/run-lifecycle-records';
import { rackOffsetRtpValues, RACK_RTP } from '$lib/server/services/deck-calibration/rack-offsets';
import { loadCalibratorFixture } from '$lib/server/services/deck-calibration/tip-calibrator';
import { resolveLabwareForRobot } from '$lib/server/opentrons/maintenance-records';
import { resolveMoveSet, resolveSequence } from '$lib/server/robot-arm-animation';
import { DEFAULT_RATE_HZ } from '$lib/robot-arm/animation';
import { GATES, MAX_PER_ASPIRATION_UL } from '$lib/robot-arm/gate-volumes';
import type { ArmAnimationInput, CompileInputs } from '$lib/step-program/compile';
import type { CompileOptions } from '$lib/step-program/types';
import { STAGE_PY_DECLARED, STAGE_PY_SCHEMA, pyDefault } from './py-defaults';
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

/** One animation of ArmWaxFillSettings, resolved, with its own rateHz filled. */
export async function resolveAnimation(ref: AnimationRef | null, what: string): Promise<ArmAnimationInput & { rateHz: number }> {
	if (!ref) return refuse(`${what} Animation Not Chosen`);
	let r;
	try {
		r = ref.kind === 'sequence' ? await resolveSequence(ref.id) : await resolveMoveSet(ref.id);
	} catch (e) {
		return refuse(`${what} Animation Not Found: ${e instanceof Error ? e.message : String(e)}`);
	}
	if (r.summary.archived) refuse(`${what} Animation Archived`);
	if (!r.keyframes.some((k) => !k.fire)) refuse(`${what} Animation Has No Poses`);
	return { kind: ref.kind, id: ref.id, name: r.summary.name, keyframes: r.keyframes, rateHz: animationRateHz(ref.kind, r.summary) };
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

	const settings = await getSettings();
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
	const loadNames = rackLoadNamesFor('wax', {}, STAGE_PY_DECLARED);
	const tubeName = loadNames['10'];
	const tipName = loadNames['11'];
	if (!tubeName || !tipName) return refuse('Rack Load Names Unknown');
	const rack = await rackOffsetRtpValues(robotId, STAGE_PY_SCHEMA, loadNames, rackLineForSchema(STAGE_PY_DECLARED));
	const offsetOf = (slotName: '10' | '11') => {
		const n = RACK_RTP[slotName];
		return { x: numOr(rack.rtp[n.x], 0), y: numOr(rack.rtp[n.y], 0), z: numOr(rack.rtp[n.z], 0) };
	};
	const definitionOf = async (loadName: string): Promise<unknown> => {
		try {
			return (await resolveLabwareForRobot(loadName, { robotId, rackLine: 'arm' })).definition; // ARM-LINE-PIN: this robot's frozen copy when it has one
		} catch (e) {
			return refuse(`Labware Definition Missing: ${loadName}`);
		}
	};
	const [tubeDef, tipDef] = await Promise.all([definitionOf(tubeName), definitionOf(tipName)]);

	// First tip: the BIMS tip cursor, exactly as a protocol-mode start sends bims_next_tip_index.
	const tip = await bimsNextTipIndex(robotId, tipName, false);

	const [grab, withdraw] = [await resolveAnimation(settings.grabAnimation, 'Grab'), await resolveAnimation(settings.withdrawAnimation, 'Withdraw')];
	const fail = settings.failAnimation ? await resolveAnimation(settings.failAnimation, 'Fail') : null;
	const rateOf = (a: ArmAnimationInput & { rateHz: number }) => `${a.name} ${a.rateHz} Hz (${a.kind === 'move_set' ? 'move set rateHz' : 'sequence, default rate'})`;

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
		tiprack: `arm_line_labware_pins (else labware_definitions) ${tipName} + arm_line_labware_offsets slot 11`,
		tuberack: `arm_line_labware_pins (else labware_definitions) ${tubeName} + arm_line_labware_offsets slot 10`,
		tip: 'bimsNextTipIndex (BIMS tip cursor)',
		arm: 'arm_wax_fill_settings grab / withdraw / fail animations',
		rateHz: `per animation: grab ${rateOf(grab)}; withdraw ${rateOf(withdraw)}${fail ? `; fail ${rateOf(fail)}` : ''}; arm.rateHz = the grab's`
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
		tiprack: { loadName: tipName, definition: tipDef, offset: offsetOf('11') },
		tuberack: { loadName: tubeName, definition: tubeDef, offset: offsetOf('10') },
		tip: { firstTipIndex: tip.index >= 0 ? tip.index : 0, exact: tip.exact, refilled: false },
		arm: { grab, withdraw, fail, rateHz: grab.rateHz },
		sources
	};
}

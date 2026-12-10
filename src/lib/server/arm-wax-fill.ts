/**
 * Robot-arm wax fill line (/manufacturing/cart-mfg/robot-arm/wax-fill).
 *
 * One cart at a time: the OT-2 gantry is homed, the arm plays its GRAB
 * animation (an Animate move set or sequence) to put a cart on the arm's
 * single-cart stage, the gantry scanner reads the cart at the taught scan
 * position (a one-slot scanner sweep), the OT-2 runs its wax-filling protocol
 * on that one cart, the gantry is homed again and the arm plays its WITHDRAW
 * animation. The browser drives each
 * step through the page's actions (the same pattern as the Animate verified
 * run and the two-phase OT-2 start), so every step's ids are on the
 * ArmWaxFillRun before the next one starts and a reload resumes the cycle.
 *
 * Reused as-is: Animate playback (playMoveSet / playSequence, afterPlay),
 * the production scanner sweep (/api/scanner/sweep, called by the browser),
 * and the wax run lifecycle (startRunQueue → the robot's current wax-filling
 * protocol with the freshness gate; recordRunFinishedQueue → the cart goes
 * wax_filled and the WaxFillingRun completes, releasing the robot).
 *
 * The animations are chosen once and kept (ArmWaxFillSettings); the page
 * only re-asks after an explicit "Change animations". Calibration is per
 * OT-2 (ArmWaxFillCalibration): the scan position is mirrored into a
 * one-slot OpentronsScannerPositionSet so the sweep code reads it unchanged;
 * the cart location — the rim of the cart's first wax hole, taught
 * TIP-NEUTRAL (live minus the teaching tip's calibrator probe) — is sent to
 * the stage protocol (protocols/Wax_Filling_GEN7_ArmStage.py) as
 * arm_cart_x/y/z plus the stage's cart rotation. A robot still running the
 * 24-slot carriage protocol (no arm_cart_* in its schema) falls back to the
 * legacy deck-position stopgap.
 *
 * ARM-WAX-LOOP-B (2026-10-29, docs/prds/ARM-WAX-LOOP-B-ONE-RUN-PER-LOOP.md):
 * ONE OT-2 run serves the whole loop and ONE tip serves every cart of it. The
 * protocol homes, takes its tip, probes it once, aspirates, parks the tip IN
 * the wax tube (the wax stays warm) and pauses `ARM PARKED 1`. Per cart BIMS
 * resumes it with an instruction the bridge daemon writes to /data/arm_loop.json
 * (scan → the gantry goes to the taught scan position and pauses `ARM AT_SCAN
 * <i>`, the daemon reads the scanner over serial; fill → the 12 holes, back to
 * the tube, re-aspirate, park, `ARM PARKED <i+1>`; skip → back to the tube and
 * park; end → tip to the trash, home, the run ends).
 *
 * Collision rule (Alejandro, 2026-10-29): the OT-2 and the arm may move at the
 * same time as long as the OT-2 is not at the calibrator and not over the
 * stage. So the arm plays (grab, withdraw, the fail animation) only while the
 * run is paused `ARM PARKED <i>` — the robot itself reports it (assertRunParked)
 * — and never at AT_SCAN; the run leaves the tube only on a BIMS resume, sent
 * after the arm's play has settled. The last cart's `end` goes out before its
 * withdraw, so the tip-to-trash and the home overlap the arm. Amendment
 * (Alejandro, 2026-11-05): the WITHDRAW of a cart may begin as soon as the
 * protocol announces `ARM FILLED <i>` — its final row filled, the tip out of
 * the last hole — while the gantry is still leaving the stage for the tube;
 * the next grab and the fail animation keep waiting for CLEAR / PARKED. The OT-2 pipette
 * still goes ALL THE WAY UP before every move that leaves the tube or the
 * stage (the lift rule, in the protocol and the Stage Calibration Studio).
 *
 * The FIRST grab (Alejandro, 2026-11-06, after the arm moved too early): the
 * arm waits for `ARM CALIBRATED`, which the protocol announces only once the
 * calibrator probe has SUCCEEDED. The probe is also the only tip-presence check
 * the OT-2 has: a pipette with no tip pauses at NO TIP DETECTED and the arm
 * stays put until a tip is on and calibrated. 'ARM PROBING' is a status marker
 * only; the Setup option that let the grab start there (2026-10-30) is gone.
 *
 * Later: the cart-drop unit that dispenses carts for the arm will slot in
 * before the grab step; nothing here assumes where the arm picks a cart up.
 */
import {
	connectDB,
	generateId,
	ArmWaxFillCalibration,
	ArmWaxFillRun,
	ArmWaxFillSettings,
	AuditLog,
	BucketCycle,
	CartridgeRecord,
	OpentronProtocol,
	OpentronsRobot,
	OpentronsScannerPositionSet,
	OpentronsScannerSweepRun,
	Ot2BridgeCommand,
	TipCalibratorFixture,
	WaxFillingRun
} from '$lib/server/db';
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { checkRobotConflict, findRobotConflict } from '$lib/server/manufacturing/resource-locks';
import { getRobotsHealth, type RobotHealth } from '$lib/server/opentrons/health';
import { consumeCarts, findBucketLabels, BucketError } from '$lib/server/services/bucket-service';
import { currentProtocolEntry, recordResyncUpload } from '$lib/server/opentrons/protocol-freshness';
import { recordArmLoopStep, syncOt2Robot } from '$lib/server/ot2-move-log';
import { recordPiLoopEvents } from '$lib/server/arm-drive-log';
import { logPlayArrivalLater } from '$lib/server/robot-arm-arrival';
import { saveFillProfile } from '$lib/server/arm-wax-fill-profile';
import { pruneRobotStore } from '$lib/server/opentrons/robot-prune';
import { afterResponse } from '$lib/server/robot-arm-client';
import { assembleProtocolUpload, bridgeDeviceIdForRobot, getRobot, uploadAssembledProtocol } from '$lib/server/opentrons/proxy';
// 2026-11-06: every robot read / action goes through the arm Pi's cable link when it is
// usable (one HTTPS hop, ~2 ms on the cable) and through the Mongo queue otherwise.
import { armLinkFor, armPiUrls, armScanAvailable, armScanWait, armSetInstruction, armWriteFile, ot2Delete, ot2Get, ot2Post, ot2WaitChange } from '$lib/server/ot2-arm-link';
import { ARM_LOOP_INSTRUCTION_PATH, isParkedFor, parseArmPause, type ArmLoopAction, type ArmLoopInstruction, type ArmPause, armMayMove, atScanFor, parseArmComment, type ArmMarker, type ArmMoveWant, tornPauseRead } from '$lib/robot-arm/arm-loop-protocol';
import { nextStudioTipWell, setManualNextTip } from '$lib/server/opentrons/tip-cursor';
import { missingDeclaredParams } from '$lib/server/opentrons/declared-params';
import { TIP_PROFILE, asTipProfile, plausibleZ, resolveCalibratorPoint, type TipProfile } from '$lib/server/services/deck-calibration/tip-calibrator';
import {
	DISPENSE_DEPTH_LIMITS,
	CART_LOCATION_LIMITS,
	HOLE_OFFSET_LIMIT_MM,
	STAGE_ROTATION_DEFAULT_DEG,
	STAGE_LINE_SPEC,
	STAGE_WELL_NAMES,
	WAX_HOLE_DEPTH_MM,
	depthFromLive,
	holeOffsetParamNames,
	lineTargets,
	reagentOriginFromWax,
	stageTargets,
	type HoleOffsets,
	type PipetteSize,
	type StageHole,
	type StageLine
} from '$lib/robot-arm/stage-geometry';
import { CAL_Z_LIMITS } from '$lib/server/services/deck-calibration/tip-calibrator';
import { DRY_FILL_TUBE, planDryFill, type DryFillPlan } from '$lib/robot-arm/dry-fill-plan';
import { REAGENT_DRY_FILL_TUBE, REAGENT_RECIPE, planReagentDryFill } from '$lib/robot-arm/reagent-dry-fill-plan';
// The two stage protocols ship with the app: picking a Pipette Size on the Stage
// page puts the matching one on the robot when it is not there already.
import WAX_STAGE_PY from '../../../protocols/Wax_Filling_GEN7_ArmStage.py?raw';
import REAGENT_STAGE_PY from '../../../protocols/Reagent_Filling_GEN7_ArmStage.py?raw';
import { GATES, MAX_PER_ASPIRATION_UL, gateVolumesFrom, gateVolumesText, parseGateVolumes, rowTotalUl, tripsPerRow, type GateKey, type GateVolumes } from '$lib/robot-arm/gate-volumes';
import { calibrationRtpValues } from '$lib/server/opentrons/calibration-rtps';
import { logChangesFromAudit } from '$lib/server/robot-arm-change-log';
import { AUDIT_CHANGE_ACTIONS } from '$lib/robot-arm/change-from-audit';
import { resolveLabwareForRobot } from '$lib/server/opentrons/maintenance-records';
import {
	isActionFail,
	recordRunFinishedQueue,
	startRunQueue,
	stopRunQueue
} from '$lib/server/opentrons/run-lifecycle-records';
import {
	AnimateError,
	getMoveSet,
	getSequence,
	listMoveSets,
	listSequences,
	playMoveSet,
	playSequence,
	playbackActive,
	stopPlayback,
	animationEnd,
	animationStart,
	checkArrival,
	playChain,
	type AnimationEnd,
	type ArrivalCheck,
	type PlayResult
} from '$lib/server/robot-arm-animation';

type User = { _id: string; username: string };

export class ArmWaxFillError extends Error {
	status: number;
	constructor(message: string, status = 400) {
		super(message);
		this.status = status;
	}
}

/** Title of the one-slot scanner position set this line keeps per robot. */
export const SCAN_SET_TITLE = 'Arm wax fill — single cart';
/** Protocol run-time parameters the cart location is sent as, when declared. */
export const CART_LOCATION_RTPS = ['arm_cart_x', 'arm_cart_y', 'arm_cart_z'] as const;
/**
 * The three wax channels, each one row of four holes, with the RTP names the
 * carriage protocol's checkboxes use (the stage protocols declare the same).
 * On the stage the cart has one taught orientation: C is row X (the first row
 * from the taught hole), B row W, A row V.
 */
export const CHANNELS = [
	{ key: 'c', rtp: 'row_pattern_0', label: 'C (row X)' },
	{ key: 'b', rtp: 'row_pattern_1', label: 'B (row W)' },
	{ key: 'a', rtp: 'row_pattern_2', label: 'A (row V)' }
] as const;
export type ChannelKey = (typeof CHANNELS)[number]['key'];
/** Prefix of the error a *Done step raises when the arm did not reach its animation's end; the page keeps the loop open on it. */
export const ARRIVAL_MISS = 'ARM DID NOT ARRIVE:';
/** A stored .py that declares the taught-cart RTPs (a stage protocol). */
const STAGE_MARKER = `variable_name="${CART_LOCATION_RTPS[0]}"`;
/**
 * The old p300 / air rehearsal of the stage fill (removed 2026-12-07, Alejandro: "we
 * only need real runs"; a dry run = the wax moved out of the way, same steps). Its
 * library rows are never offered or deployed again.
 */
const REHEARSAL_MARKER = 'variable_name="z_cal_p300"';
/**
 * The reagent stage protocol (Reagent_Filling_GEN7_ArmStage.py, 2026-12-07). It
 * also declares arm_cart_x, so every wax-stage list, library add and deploy
 * below leaves it out; it lives on the robot under its own protocol type.
 */
const REAGENT_STAGE_MARKER = 'variable_name="reagent"';
/**
 * The robot protocols[] entry the reagent stage protocol is kept under. Its own
 * type, never 'reagent-filling': the normal reagent fill on the same robot reads
 * that entry (and its run-start re-sync the library rows filed under it), and it
 * must never pick up the arm's protocol. The library row is filed as 'other'.
 */
export const ARM_REAGENT_PROTOCOL_TYPE = 'arm-reagent-filling';
export const REAGENT_STAGE_FILE = 'Reagent_Filling_GEN7_ArmStage.py';
export const WAX_STAGE_FILE = 'Wax_Filling_GEN7_ArmStage.py';

/**
 * The FAIL ROUTE. A step listed here that fails does not end the loop where it
 * stands: the cycle goes to step 'fail' (failedStep = the step, error = why),
 * the OT-2 gantry is homed, the arm plays the FAIL animation (chosen on the
 * Animations card like grab and withdraw; it may be the withdraw animation)
 * and only then does the loop end as failed. Today only the scan takes it:
 * the scanner read nothing (sweep errored, timed out or completed without a
 * barcode), or it read a barcode but the cart is not in the right state to be
 * filled (not a backed cart, a bucket label, unknown outside test mode). With
 * Setup's barcode-present-only box only the first applies. A
 * failure of the fail route itself (home refused, play refused) ends the loop
 * the plain way, with the cart still on the stage. More fail modes add their
 * step here and call enterFailRoute.
 */
export const FAIL_ROUTE_STEPS = ['scan', 'decide'] as const;
export type FailRouteStep = (typeof FAIL_ROUTE_STEPS)[number];
/**
 * Where a loop may start its first cart (Alejandro, 2026-11-05): grab (the
 * default), or with a cart ALREADY on the stage — scan, fill ('decide', the
 * cart's barcode typed since nothing scanned it) or withdraw (a filled cart).
 * The OT-2 run starts the same way regardless (home, tip, probe, park →
 * PARKED 1); only the arm's and BIMS's first moves change. A withdraw start
 * skips the protocol's cart 1 so its count and the loop's stay in step.
 */
export const START_STEPS = ['grab', 'scan', 'decide', 'withdraw'] as const;
export type StartStep = (typeof START_STEPS)[number];

export type AnimationKind = 'move_set' | 'sequence';
export interface AnimationRef {
	kind: AnimationKind;
	id: string;
	name: string | null;
}

const opRef = (u: User) => ({ _id: u._id, username: u.username });

async function audit(user: User, action: string, tableName: string, recordId: string, newData: Record<string, unknown>) {
	const _id = generateId();
	await AuditLog.create({
		_id,
		tableName,
		recordId,
		action,
		newData: { ...newData, userId: user._id },
		changedAt: new Date(),
		changedBy: user.username
	});
	// Setup, Stage Calibration and protocol deploys are arm changes too (2026-11-06): the Change Log gets them.
	if (AUDIT_CHANGE_ACTIONS.has(action)) await logChangesFromAudit({ _id: user._id, username: user.username }, { _id, action, tableName, recordId, newData });
}

/** Scanner deviceId convention shared with the scanner pages: ot2-<slot>-scanner. */
export function scannerDeviceIdForRobot(robotName: string | undefined | null): string {
	const match = (robotName ?? '').match(/\b([A-Z]\d{2})\b/);
	const slot = match?.[1]?.toLowerCase();
	return slot ? `ot2-${slot}-scanner` : 'unknown-scanner';
}

function num(v: unknown, what: string): number {
	const n = Number(v);
	if (!Number.isFinite(n)) throw new ArmWaxFillError(`${what} must be a number.`);
	return n;
}

/** "move_set:<id>" | "sequence:<id>" → the ref, with the record's current name. */
async function resolveAnimation(raw: unknown, what: string): Promise<AnimationRef> {
	const s = String(raw ?? '').trim();
	const i = s.indexOf(':');
	const kind = s.slice(0, i);
	const id = s.slice(i + 1);
	if ((kind !== 'move_set' && kind !== 'sequence') || !id) throw new ArmWaxFillError(`Pick a ${what} animation.`);
	const rec = kind === 'move_set' ? await getMoveSet(id) : await getSequence(id);
	if (!rec) throw new ArmWaxFillError(`The ${what} animation no longer exists — reload the page.`, 404);
	if (rec.archived) throw new ArmWaxFillError(`"${rec.name}" is archived — restore it in Animate or pick another ${what} animation.`);
	return { kind, id, name: rec.name };
}

// ── settings ─────────────────────────────────────────────────────────────

export interface SettingsView {
	robotId: string | null;
	cartPosition: number;
	waxSourceLot: string | null;
	testMode: boolean;
	/** Which channels (rows of four holes) the stage fill does: C = row X, B = row W, A = row V. */
	channels: Record<ChannelKey, boolean>;
	/** Wax per gate, µL, sent as vol_gate1…4 (2026-11-09; defaults are the carriage line's). */
	gateVolumes: GateVolumes;
	/** The withdraw of a cart and the grab of the next play as ONE arm path. */
	chainGrab: boolean;
	/** Robot calls and the loop's instructions go through the arm Pi's cable link when it is up (2026-11-06). */
	useArmLink: boolean;
	/** The arm Pi drives the loop's steps; the browser only watches (2026-11-06; on by default since 2026-11-16). */
	armPiDrives: boolean;
	/**
	 * Barcode present only (2026-11-06): the scan only asks whether a barcode is
	 * there — nothing is looked up, no cart is put on the wax run or advanced;
	 * only an empty read fails.
	 */
	scanPresenceOnly: boolean;
	/** Skip Tip Calibration Error (2026-12-09): the probe's switches are stood in for (both run modes). */
	skipTipCalError: boolean;
	grabAnimation: AnimationRef | null;
	withdrawAnimation: AnimationRef | null;
	failAnimation: AnimationRef | null;
	animationsChangedAt: string | null;
	animationsChangedBy: string | null;
}

function animRef(d: any): AnimationRef | null {
	return d?.kind && d?.id ? { kind: d.kind, id: String(d.id), name: d.name ?? null } : null;
}

function settingsView(d: any): SettingsView {
	return {
		robotId: d?.robotId ?? null,
		cartPosition: Number(d?.cartPosition) || 1,
		waxSourceLot: d?.waxSourceLot ?? null,
		testMode: !!d?.testMode,
		// Default channel A only (Alejandro, 2026-11-04): C and B are on only when saved so.
		channels: { c: d?.channels?.c === true, b: d?.channels?.b === true, a: d?.channels?.a !== false },
		gateVolumes: gateVolumesFrom(d?.gateVolumes),
		chainGrab: d?.chainGrab !== false,
		useArmLink: d?.useArmLink !== false,
		armPiDrives: d?.armPiDrives !== false,
		scanPresenceOnly: d?.scanPresenceOnly === true,
		skipTipCalError: d?.skipTipCalError === true,
		grabAnimation: animRef(d?.grabAnimation),
		withdrawAnimation: animRef(d?.withdrawAnimation),
		failAnimation: animRef(d?.failAnimation),
		animationsChangedAt: d?.animationsChangedAt ? new Date(d.animationsChangedAt).toISOString() : null,
		animationsChangedBy: d?.animationsChangedBy?.username ?? null
	};
}

export async function getSettings(): Promise<SettingsView> {
	await connectDB();
	return settingsView(await ArmWaxFillSettings.findById('default').lean());
}

/**
 * Whether the scan only asks that a barcode is THERE (Alejandro, 2026-11-06):
 * any barcode passes, nothing is looked up, the cart is not put on the wax run
 * and not advanced; only an empty read takes the fail route. On when Setup's
 * "Accept Any Barcode, Record Nothing" is on.
 */
export function scanPresenceOnly(settings: Pick<SettingsView, 'scanPresenceOnly'>): boolean {
	return settings.scanPresenceOnly;
}

export async function saveSetup(
	user: User,
	input: {
		robotId: unknown;
		cartPosition: unknown;
		waxSourceLot: unknown;
		testMode: boolean;
		channels?: Record<ChannelKey, boolean>;
		/** Setup's four volume boxes; left out = the saved volumes stay. */
		gateVolumes?: Partial<Record<GateKey, unknown>>;
		chainGrab?: boolean;
		useArmLink?: boolean;
		scanPresenceOnly?: boolean;
		/** Left out = the saved value stays. */
		skipTipCalError?: boolean;
		armPiDrives?: boolean;
	}
): Promise<SettingsView> {
	await connectDB();
	// The robot is chosen from the Run card's menu (switchRobot, 2026-11-05); Setup keeps the current one.
	const current = settingsView(await ArmWaxFillSettings.findById('default').lean());
	const robotId = String(input.robotId ?? '').trim() || current.robotId || '';
	if (!robotId) throw new ArmWaxFillError('Pick the OT-2 the arm feeds from the robot menu on the Run card.');
	const channels: Record<ChannelKey, boolean> = { c: input.channels?.c === true, b: input.channels?.b === true, a: input.channels?.a !== false };
	if (!channels.c && !channels.b && !channels.a) throw new ArmWaxFillError('Tick at least one channel (C, B or A) to fill.');
	let gateVolumes = current.gateVolumes;
	if (input.gateVolumes) {
		try {
			gateVolumes = parseGateVolumes(input.gateVolumes);
		} catch (e) {
			throw new ArmWaxFillError(e instanceof Error ? e.message : String(e));
		}
		const tooBig = gateTooBig(gateVolumes, await protocolFor(robotId).catch(() => null));
		if (tooBig) throw new ArmWaxFillError(tooBig);
	}
	const chainGrab = input.chainGrab !== false;
	const useArmLink = input.useArmLink !== false;
	const armPiDrives = input.armPiDrives !== false;
	const presenceOnly = input.scanPresenceOnly === true;
	const skipTipCalError = input.skipTipCalError === undefined ? current.skipTipCalError : input.skipTipCalError === true;
	const robot = (await OpentronsRobot.findById(robotId).select('_id name isActive').lean()) as any;
	if (!robot || robot.isActive === false) throw new ArmWaxFillError('That robot is not active.', 404);
	const cartPosition = input.cartPosition === null || input.cartPosition === undefined || String(input.cartPosition).trim() === '' ? 1 : Math.round(num(input.cartPosition, 'Cart position'));
	if (cartPosition < 1 || cartPosition > 24) throw new ArmWaxFillError('Cart position must be 1–24.');
	const waxSourceLot = String(input.waxSourceLot ?? '').trim().slice(0, 100) || null;
	const before = settingsView(await ArmWaxFillSettings.findById('default').lean());
	await ArmWaxFillSettings.updateOne(
		{ _id: 'default' },
		{ $set: { robotId, cartPosition, waxSourceLot, testMode: !!input.testMode, channels, gateVolumes, chainGrab, useArmLink, scanPresenceOnly: presenceOnly, skipTipCalError, armPiDrives, updatedBy: opRef(user) } },
		{ upsert: true }
	);
	await audit(user, 'arm_wax_fill.setup', 'arm_wax_fill_settings', 'default', {
		robotId,
		robotName: robot.name,
		cartPosition,
		waxSourceLot,
		testMode: !!input.testMode,
		channels,
		gateVolumes,
		chainGrab,
		useArmLink,
		scanPresenceOnly: presenceOnly,
		skipTipCalError,
		armPiDrives,
		before: {
			robotId: before.robotId,
			cartPosition: before.cartPosition,
			waxSourceLot: before.waxSourceLot,
			testMode: before.testMode,
			channels: before.channels,
			gateVolumes: before.gateVolumes,
			chainGrab: before.chainGrab,
			useArmLink: before.useArmLink,
			scanPresenceOnly: before.scanPresenceOnly,
			skipTipCalError: before.skipTipCalError,
			armPiDrives: before.armPiDrives
		}
	});
	return settingsView(await ArmWaxFillSettings.findById('default').lean());
}

/**
 * Switch the OT-2 the arm feeds (the Run tab's robot menu, 2026-11-05). Only
 * `robotId` changes; every other Setup value is kept. Refused while a loop is
 * running: the loop's run lives on the robot it started on.
 */
export async function switchRobot(user: User, rawRobotId: unknown): Promise<SettingsView> {
	await connectDB();
	const robotId = String(rawRobotId ?? '').trim();
	if (!robotId) throw new ArmWaxFillError('Pick the OT-2 the arm feeds.');
	const active = await activeLoop();
	if (active) throw new ArmWaxFillError('Not while a run is on: stop it first, then switch robots.', 409);
	const robot = (await OpentronsRobot.findById(robotId).select('_id name isActive').lean()) as any;
	if (!robot || robot.isActive === false) throw new ArmWaxFillError('That robot is not active.', 404);
	const before = settingsView(await ArmWaxFillSettings.findById('default').lean());
	if (before.robotId === robotId) return before;
	await ArmWaxFillSettings.updateOne({ _id: 'default' }, { $set: { robotId, updatedBy: opRef(user) } }, { upsert: true });
	await audit(user, 'arm_wax_fill.switch_robot', 'arm_wax_fill_settings', 'default', {
		robotId,
		robotName: robot.name,
		before: { robotId: before.robotId }
	});
	return settingsView(await ArmWaxFillSettings.findById('default').lean());
}

/** Only called after the operator explicitly chose to change them. */
export async function saveAnimations(user: User, input: { grab: unknown; withdraw: unknown; fail: unknown }): Promise<SettingsView> {
	await connectDB();
	const grab = await resolveAnimation(input.grab, 'grab');
	const withdraw = await resolveAnimation(input.withdraw, 'withdraw');
	// The fail animation may be any animation, the withdraw one included.
	const failAnim = await resolveAnimation(input.fail, 'fail');
	const before = settingsView(await ArmWaxFillSettings.findById('default').lean());
	const now = new Date();
	await ArmWaxFillSettings.updateOne(
		{ _id: 'default' },
		{ $set: { grabAnimation: grab, withdrawAnimation: withdraw, failAnimation: failAnim, animationsChangedAt: now, animationsChangedBy: opRef(user), updatedBy: opRef(user) } },
		{ upsert: true }
	);
	await audit(user, 'arm_wax_fill.animations', 'arm_wax_fill_settings', 'default', {
		grab,
		withdraw,
		fail: failAnim,
		before: { grab: before.grabAnimation, withdraw: before.withdrawAnimation, fail: before.failAnimation }
	});
	return settingsView(await ArmWaxFillSettings.findById('default').lean());
}

// ── calibration ──────────────────────────────────────────────────────────

export interface TaughtPoint {
	x: number;
	y: number;
	z: number;
	taughtAt: string | null;
	taughtBy: string | null;
	testScanBarcode: string | null;
	/**
	 * Cart location only: the calibrator probe adjust of the tip it was taught
	 * with. x/y above are tip-neutral (live − this). Null = taught raw, which the
	 * stage protocol must not be run on (readiness blocks it).
	 */
	tipAdjust: { x: number; y: number } | null;
	tipWell: string | null;
}

export interface DispenseDepthView {
	/** mm below the first hole's rim the tip end dispenses at; negative = hover above it. */
	mm: number;
	liveZ: number | null;
	taughtAt: string | null;
	taughtBy: string | null;
}

export interface CalibrationView {
	robotId: string;
	/** Which fill this view is: the wax holes or the reagent wells (Pipette Size p20 / p300). */
	line: StageLine;
	/** Reagent only: the first reagent well is not taught yet, so it is placed from the taught first wax hole. */
	cartLocationDerived: boolean;
	scanPosition: TaughtPoint | null;
	scanPositionSetId: string | null;
	cartLocation: TaughtPoint | null;
	/** Null = not taught; the stage protocol's default (hover 1 mm above the rim) would apply, so readiness blocks. */
	dispenseDepth: DispenseDepthView | null;
	/** The cart's rotation on the stage, degrees CCW from above about the first hole (arm_cart_rotation_deg). */
	stageRotationDeg: number;
	/** The 12 wax-hole rims laid out from the taught cart location (tip-neutral) plus each hole's correction, or null until it is taught. */
	holes: StageHole[] | null;
	/** Per-hole corrections on the rigid lattice (the Studio's Apply / Set position / Align). */
	holeOffsets: HoleOffsets;
	/** The Studio's "Recent edits", newest first (last 50). */
	edits: StageEditView[];
	pipetteMount: 'left' | 'right';
	pipetteName: string | null;
}

export interface StageEditView {
	_id: string;
	at: string | null;
	by: string | null;
	label: string | null;
	wellName: string;
	delta: { x: number; y: number; z: number };
	after: { x: number; y: number; z: number };
}

function offsetsOf(d: any, names: readonly string[] = STAGE_WELL_NAMES): HoleOffsets {
	const out: HoleOffsets = {};
	for (const o of (d?.holeOffsets ?? []) as any[]) {
		if (!o?.name || !names.includes(o.name)) continue;
		out[o.name] = { dx: Number(o.dx) || 0, dy: Number(o.dy) || 0, dz: Number(o.dz) || 0 };
	}
	return out;
}

function point(d: any): TaughtPoint | null {
	if (!d || typeof d.x !== 'number' || typeof d.y !== 'number' || typeof d.z !== 'number') return null;
	return {
		x: d.x,
		y: d.y,
		z: d.z,
		taughtAt: d.taughtAt ? new Date(d.taughtAt).toISOString() : null,
		taughtBy: d.taughtBy?.username ?? null,
		testScanBarcode: d.testScanBarcode ?? null,
		tipAdjust: typeof d.tipAdjust?.x === 'number' && typeof d.tipAdjust?.y === 'number' ? { x: d.tipAdjust.x, y: d.tipAdjust.y } : null,
		tipWell: d.tipWell ?? null
	};
}

/** The stored teach of one line: the document itself for wax, its `reagent` block for reagent. */
function lineDoc(d: any, line: StageLine): any {
	return line === 'reagent' ? (d?.reagent ?? {}) : d;
}

/** Field path of a line's teach in the document ('cartLocation' or 'reagent.cartLocation'). */
function linePath(line: StageLine, field: string): string {
	return line === 'reagent' ? `reagent.${field}` : field;
}

/**
 * A line's first-hole point: the taught one, or — reagent only, until its first
 * well is taught — X1 placed from the taught first wax hole (same tip adjust).
 */
function lineCartLocation(d: any, line: StageLine): { point: TaughtPoint | null; derived: boolean } {
	const own = point(lineDoc(d, line)?.cartLocation);
	if (own || line === 'wax') return { point: own, derived: false };
	const wax = point(d?.cartLocation);
	if (!wax) return { point: null, derived: false };
	const rot = Number.isFinite(Number(d?.stageRotationDeg)) ? Number(d.stageRotationDeg) : STAGE_ROTATION_DEFAULT_DEG;
	const o = reagentOriginFromWax(wax.x, wax.y, wax.z, rot);
	return { point: { ...wax, x: o.x, y: o.y, z: o.z }, derived: true };
}

function calibrationView(robotId: string, d: any, line: StageLine = 'wax'): CalibrationView {
	const ld = lineDoc(d, line);
	const { point: cartLocation, derived } = lineCartLocation(d, line);
	const stageRotationDeg = Number.isFinite(Number(d?.stageRotationDeg)) ? Number(d.stageRotationDeg) : STAGE_ROTATION_DEFAULT_DEG;
	const dd = ld?.dispenseDepth;
	const holeOffsets = offsetsOf(ld, STAGE_LINE_SPEC[line].names);
	const edits: StageEditView[] = ((ld?.edits ?? []) as any[])
		.slice(-50)
		.reverse()
		.map((e) => ({
			_id: String(e._id),
			at: iso(e.at),
			by: e.by?.username ?? null,
			label: e.label ?? null,
			wellName: String(e.wellName),
			delta: { x: Number(e.delta?.x) || 0, y: Number(e.delta?.y) || 0, z: Number(e.delta?.z) || 0 },
			after: { x: Number(e.after?.x) || 0, y: Number(e.after?.y) || 0, z: Number(e.after?.z) || 0 }
		}));
	return {
		robotId,
		line,
		cartLocationDerived: derived,
		scanPosition: point(d?.scanPosition),
		scanPositionSetId: d?.scanPositionSetId ?? null,
		cartLocation,
		dispenseDepth:
			typeof dd?.mm === 'number'
				? { mm: dd.mm, liveZ: typeof dd.liveZ === 'number' ? dd.liveZ : null, taughtAt: iso(dd.taughtAt), taughtBy: dd.taughtBy?.username ?? null }
				: null,
		stageRotationDeg,
		holes: cartLocation ? lineTargets(line, cartLocation.x, cartLocation.y, cartLocation.z, stageRotationDeg, holeOffsets) : null,
		holeOffsets,
		edits,
		pipetteMount: d?.pipetteMount === 'right' ? 'right' : 'left',
		pipetteName: d?.pipetteName ?? null
	};
}

export async function getCalibration(robotId: string | null, line: StageLine = 'wax'): Promise<CalibrationView | null> {
	if (!robotId) return null;
	await connectDB();
	return calibrationView(robotId, await ArmWaxFillCalibration.findById(robotId).lean(), line);
}

/** 'wax' | 'reagent' from a form field; anything else is the wax fill. */
export function asStageLine(v: unknown): StageLine {
	return v === 'reagent' ? 'reagent' : 'wax';
}

type PointInput = { x: unknown; y: unknown; z: unknown; pipetteMount?: unknown; pipetteName?: unknown; testScanBarcode?: unknown };

function cleanPoint(input: PointInput) {
	return { x: num(input.x, 'x'), y: num(input.y, 'y'), z: num(input.z, 'z') };
}

function mountOf(input: PointInput, fallback: 'left' | 'right'): 'left' | 'right' {
	return input.pipetteMount === 'right' ? 'right' : input.pipetteMount === 'left' ? 'left' : fallback;
}

/**
 * The one-slot scanner position set this line keeps for the robot: created
 * on the first save, slot 0 overwritten on every later one. Never the
 * robot's default set — production sweeps keep theirs.
 */
async function upsertScanSet(
	user: User,
	robotId: string,
	existingId: string | null,
	p: { x: number; y: number; z: number },
	mount: 'left' | 'right',
	pipetteName: string | null,
	testScanBarcode: string | null
) {
	const now = new Date();
	let set: any = existingId ? await OpentronsScannerPositionSet.findById(existingId).lean() : null;
	if (!set || set.robotId !== robotId) set = await OpentronsScannerPositionSet.findOne({ robotId, title: SCAN_SET_TITLE }).lean();
	const slot = { slotIndex: 0, x: p.x, y: p.y, z: p.z, ...(testScanBarcode ? { testScanBarcode, testScannedAt: now } : {}) };
	if (!set) {
		const _id = generateId();
		await OpentronsScannerPositionSet.create({
			_id,
			robotId,
			title: SCAN_SET_TITLE,
			positionCount: 1,
			positions: [slot],
			isDefault: false,
			pipetteMount: mount,
			pipetteName: pipetteName ?? undefined,
			notes: 'Kept by the robot-arm wax fill page: the scan position of the single cart the arm places. Edit it there.',
			calibratedBy: opRef(user),
			calibratedAt: now,
			updatedBy: opRef(user)
		});
		return _id;
	}
	await OpentronsScannerPositionSet.updateOne(
		{ _id: set._id },
		{ $set: { positions: [slot], positionCount: 1, pipetteMount: mount, pipetteName: pipetteName ?? undefined, updatedBy: opRef(user) } }
	);
	return String(set._id);
}

export async function saveScanPosition(user: User, robotId: string, input: PointInput, line: StageLine = 'wax'): Promise<CalibrationView> {
	await connectDB();
	if (!robotId) throw new ArmWaxFillError('Save the setup (robot) first.');
	const p = cleanPoint(input);
	const prev = (await ArmWaxFillCalibration.findById(robotId).lean()) as any;
	const mount = mountOf(input, prev?.pipetteMount ?? 'left');
	const pipetteName = String(input.pipetteName ?? '').trim() || prev?.pipetteName || null;
	const testScanBarcode = String(input.testScanBarcode ?? '').trim() || null;
	const setId = await upsertScanSet(user, robotId, prev?.scanPositionSetId ?? null, p, mount, pipetteName, testScanBarcode);
	const now = new Date();
	await ArmWaxFillCalibration.updateOne(
		{ _id: robotId },
		{
			$set: {
				scanPosition: { ...p, taughtAt: now, taughtBy: opRef(user), ...(testScanBarcode ? { testScanBarcode, testScannedAt: now } : {}) },
				scanPositionSetId: setId,
				pipetteMount: mount,
				pipetteName,
				updatedBy: opRef(user)
			}
		},
		{ upsert: true }
	);
	await audit(user, 'arm_wax_fill.scan_position', 'arm_wax_fill_calibrations', robotId, { ...p, testScanBarcode, scanPositionSetId: setId, before: point(prev?.scanPosition) });
	return calibrationView(robotId, await ArmWaxFillCalibration.findById(robotId).lean(), line);
}

type CartLocationInput = PointInput & { hasTip?: unknown; adjustX?: unknown; adjustY?: unknown; tipWell?: unknown };

/**
 * The cart location is saved TIP-NEUTRAL, the way the Deck Calibration Studio
 * saves deck holes: the operator teaches with a tip that was just probed on the
 * calibrator, and what is stored is (live − that tip's probe adjust). The stage
 * protocol probes its own tip and adds that adjust back, so the wax lands in the
 * hole whichever tip is on. A point taught without a probed tip would carry the
 * teaching tip's bend into every fill, so it is refused here.
 */
export async function saveCartLocation(user: User, robotId: string, input: CartLocationInput, line: StageLine = 'wax'): Promise<CalibrationView> {
	await connectDB();
	if (!robotId) throw new ArmWaxFillError('Save the setup (robot) first.');
	const live = cleanPoint(input);
	const hasTip = String(input.hasTip ?? '') === 'true';
	const ax = Number(input.adjustX);
	const ay = Number(input.adjustY);
	if (!hasTip || !Number.isFinite(ax) || !Number.isFinite(ay)) {
		throw new ArmWaxFillError(
			'Pick up a tip and calibrate it on the tip calibrator before saving the cart location. ' +
				'The fill probes every tip the same way and adds that adjust back, so the saved point has to be ' +
				'tip-neutral (live minus the probe adjust); a point taught without a probed tip would put the wax beside the hole.'
		);
	}
	const p = { x: +(live.x - ax).toFixed(3), y: +(live.y - ay).toFixed(3), z: live.z };
	const prev = (await ArmWaxFillCalibration.findById(robotId).lean()) as any;
	const mount = mountOf(input, prev?.pipetteMount ?? 'left');
	const pipetteName = String(input.pipetteName ?? '').trim() || prev?.pipetteName || null;
	const tipWell = String(input.tipWell ?? '').trim().toUpperCase() || null;
	const now = new Date();
	// The pipette the cart was last taught with is the wax line's (the Run tab's teach aid reads it).
	const waxOnly = line === 'wax' ? { pipetteMount: mount, pipetteName } : {};
	await ArmWaxFillCalibration.updateOne(
		{ _id: robotId },
		{
			$set: {
				[linePath(line, 'cartLocation')]: { ...p, live, tipAdjust: { x: ax, y: ay }, tipWell, taughtAt: now, taughtBy: opRef(user) },
				...waxOnly,
				updatedBy: opRef(user)
			}
		},
		{ upsert: true }
	);
	await audit(user, line === 'reagent' ? 'arm_wax_fill.reagent_cart_location' : 'arm_wax_fill.cart_location', 'arm_wax_fill_calibrations', robotId, {
		line,
		...p,
		live,
		tipAdjust: { x: ax, y: ay },
		tipWell,
		pipetteMount: mount,
		pipetteName,
		before: point(lineDoc(prev, line)?.cartLocation)
	});
	return calibrationView(robotId, await ArmWaxFillCalibration.findById(robotId).lean(), line);
}

/**
 * The dispense depth: how far below the first hole's rim the TIP END sits when
 * wax is dispensed (the stage protocol's `dispense_depth`; negative = hover).
 * Taught by jogging a tip to the wanted height over the first hole — the rim
 * is the taught cart location's Z, so the depth is rim − live. The tip's X/Y
 * probe does not enter into it (Z is not probed), but a tip must be on: the
 * number is about the tip end, not the nozzle.
 */
export async function saveDispenseDepth(user: User, robotId: string, input: { z: unknown; hasTip: unknown }, line: StageLine = 'wax'): Promise<CalibrationView> {
	await connectDB();
	if (!robotId) throw new ArmWaxFillError('Save the setup (robot) first.');
	const prev = (await ArmWaxFillCalibration.findById(robotId).lean()) as any;
	const rim = lineCartLocation(prev, line).point;
	const what = line === 'reagent' ? 'reagent' : 'wax';
	if (!rim) throw new ArmWaxFillError(`Teach the cart location (the first ${line === 'reagent' ? 'reagent well' : 'wax hole'}'s rim) first — the dispense depth is measured down from it.`);
	if (String(input.hasTip ?? '') !== 'true') throw new ArmWaxFillError(`Pick up a tip first — the dispense depth is where the TIP END sits when ${what} is dispensed.`);
	const liveZ = num(input.z, 'z');
	const mm = depthFromLive(rim.z, liveZ);
	const limits = STAGE_LINE_SPEC[line].depthLimits;
	if (mm < limits.min || mm > limits.max) {
		throw new ArmWaxFillError(
			line === 'reagent'
				? `The tip is ${Math.abs(mm)} mm ${mm >= 0 ? 'below' : 'above'} the taught rim (z ${rim.z}). The reagent protocol accepts ${limits.min} to ${limits.max} mm.`
				: `The tip is ${Math.abs(mm)} mm ${mm >= 0 ? 'below' : 'above'} the taught rim (z ${rim.z}). The protocol accepts ` +
						`${DISPENSE_DEPTH_LIMITS.min} (hover ${Math.abs(DISPENSE_DEPTH_LIMITS.min)} mm above) to ${DISPENSE_DEPTH_LIMITS.max} mm into the ${WAX_HOLE_DEPTH_MM} mm-deep hole; deeper snaps tips.`
		);
	}
	const now = new Date();
	await ArmWaxFillCalibration.updateOne(
		{ _id: robotId },
		{ $set: { [linePath(line, 'dispenseDepth')]: { mm, liveZ, taughtAt: now, taughtBy: opRef(user) }, updatedBy: opRef(user) } },
		{ upsert: true }
	);
	await audit(user, line === 'reagent' ? 'arm_wax_fill.reagent_dispense_depth' : 'arm_wax_fill.dispense_depth', 'arm_wax_fill_calibrations', robotId, {
		line,
		mm,
		liveZ,
		rimZ: rim.z,
		before: lineDoc(prev, line)?.dispenseDepth?.mm ?? null
	});
	return calibrationView(robotId, await ArmWaxFillCalibration.findById(robotId).lean(), line);
}

type StageEditInput = { wellName: string; dx: number; dy: number; dz: number };

/**
 * The Stage Calibration Studio's apply engine — the twin of the Deck Studio's
 * applyBatch / applyPerWell. Each edit moves ONE hole by its own delta (deck mm,
 * tip-neutral). Two cases:
 *
 *   • every hole, same delta  → the whole cart moved: the taught cart location
 *     (the rigid lattice's origin) is translated and the per-hole corrections
 *     are left alone — "Shift whole cart". This is a re-teach of the first
 *     hole, so the delta is not capped: a cart taught 10–20 mm off is exactly
 *     what it corrects. The only bound is the protocol's arm_cart_x/y/z range
 *     (CART_LOCATION_LIMITS) — the point has to be sendable;
 *   • anything else           → each hole's correction grows by its delta, so the
 *     lattice stays where it was taught and only those holes move. Corrections
 *     are capped at HOLE_OFFSET_LIMIT_MM (the protocol's RTP bound); an edit
 *     that would exceed it is skipped and reported, never clamped — the report
 *     says to shift the whole cart instead.
 *
 * Every hole moved gets a "Recent edits" entry (delta + position after), so the
 * Studio's history table and client-side undo (apply the inverse) work as on a deck.
 */
export async function applyStageEdits(
	user: User,
	robotId: string,
	rawEdits: unknown,
	rawLabel: unknown,
	line: StageLine = 'wax'
): Promise<{ calibration: CalibrationView; applied: number; failed: { wellName: string; reason: string }[]; mode: 'translate' | 'offsets' }> {
	await connectDB();
	if (!robotId) throw new ArmWaxFillError('Save the setup (robot) first.');
	let parsed: any;
	try {
		parsed = typeof rawEdits === 'string' ? JSON.parse(rawEdits) : rawEdits;
	} catch {
		throw new ArmWaxFillError('edits must be JSON.');
	}
	if (!Array.isArray(parsed) || parsed.length === 0) throw new ArmWaxFillError('No edits.');
	const names = STAGE_LINE_SPEC[line].names;
	const edits: StageEditInput[] = [];
	for (const e of parsed) {
		const wellName = String(e?.wellName ?? '').trim().toUpperCase();
		const dx = Number(e?.dx ?? 0), dy = Number(e?.dy ?? 0), dz = Number(e?.dz ?? 0);
		if (!names.includes(wellName)) throw new ArmWaxFillError(`${wellName || '(blank)'} is not one of the cart's ${line === 'reagent' ? 'reagent wells' : 'wax holes'}.`);
		if (![dx, dy, dz].every(Number.isFinite)) throw new ArmWaxFillError(`Delta for ${wellName} must be numbers.`);
		if (edits.some((x) => x.wellName === wellName)) throw new ArmWaxFillError(`${wellName} appears twice.`);
		edits.push({ wellName, dx, dy, dz });
	}
	const label = String(rawLabel ?? '').trim().slice(0, 120) || null;
	const prev = (await ArmWaxFillCalibration.findById(robotId).lean()) as any;
	const rim = lineCartLocation(prev, line).point;
	if (!rim) throw new ArmWaxFillError('Teach the cart location (the first wax hole) first — the holes are laid out from it.');
	const rotation = Number.isFinite(Number(prev?.stageRotationDeg)) ? Number(prev.stageRotationDeg) : 0;
	const offsets = offsetsOf(lineDoc(prev, line), names);
	const failed: { wellName: string; reason: string }[] = [];
	const uniform = edits.every((e) => e.dx === edits[0].dx && e.dy === edits[0].dy && e.dz === edits[0].dz);
	const whole = edits.length === names.length && uniform;
	let cart = { x: rim.x, y: rim.y, z: rim.z };
	let moved: StageEditInput[] = [];
	if (whole) {
		const d = edits[0];
		if (d.dx === 0 && d.dy === 0 && d.dz === 0) throw new ArmWaxFillError('Zero delta — nothing to apply.');
		cart = { x: +(rim.x + d.dx).toFixed(3), y: +(rim.y + d.dy).toFixed(3), z: +(rim.z + d.dz).toFixed(3) };
		const { xy, z } = CART_LOCATION_LIMITS;
		if (cart.x < xy.min || cart.x > xy.max || cart.y < xy.min || cart.y > xy.max || cart.z < z.min || cart.z > z.max) {
			throw new ArmWaxFillError(
				`Shifting the whole cart by (${d.dx}, ${d.dy}, ${d.dz}) would put the first hole at (${cart.x}, ${cart.y}, ${cart.z}), ` +
					`outside the protocol's ${xy.min}–${xy.max} mm (x, y) / ${z.min}–${z.max} mm (z) range.`
			);
		}
		moved = edits;
	} else {
		for (const e of edits) {
			if (e.dx === 0 && e.dy === 0 && e.dz === 0) continue;
			const cur = offsets[e.wellName] ?? { dx: 0, dy: 0, dz: 0 };
			const next = { dx: +(cur.dx + e.dx).toFixed(3), dy: +(cur.dy + e.dy).toFixed(3), dz: +(cur.dz + e.dz).toFixed(3) };
			if (Math.max(Math.abs(next.dx), Math.abs(next.dy), Math.abs(next.dz)) > HOLE_OFFSET_LIMIT_MM) {
				failed.push({ wellName: e.wellName, reason: `correction would be ${JSON.stringify(next)} — over the ±${HOLE_OFFSET_LIMIT_MM} mm the protocol accepts; shift the whole grid instead` });
				continue;
			}
			offsets[e.wellName] = next;
			moved.push(e);
		}
		if (!moved.length) {
			throw new ArmWaxFillError(
				failed.length ? `Nothing applied — ${failed.map((f) => `${f.wellName}: ${f.reason}`).join('; ')}` : 'Zero delta — nothing to apply.'
			);
		}
	}
	const after = new Map(lineTargets(line, cart.x, cart.y, cart.z, rotation, offsets).map((h) => [h.name, h]));
	const now = new Date();
	const history = moved.map((e) => ({
		_id: generateId(),
		at: now,
		by: opRef(user),
		label,
		wellName: e.wellName,
		delta: { x: e.dx, y: e.dy, z: e.dz },
		after: { x: after.get(e.wellName)!.x, y: after.get(e.wellName)!.y, z: after.get(e.wellName)!.z }
	}));
	const $set: Record<string, unknown> = {
		[linePath(line, 'holeOffsets')]: names.filter((n) => offsets[n]).map((n) => ({ name: n, ...offsets[n] })),
		updatedBy: opRef(user)
	};
	// A reagent first well still placed from the wax hole becomes its own taught point on a whole-cart shift.
	if (whole) $set[linePath(line, 'cartLocation')] = { ...(lineDoc(prev, line)?.cartLocation ?? rim), x: cart.x, y: cart.y, z: cart.z };
	await ArmWaxFillCalibration.updateOne({ _id: robotId }, { $set, $push: { [linePath(line, 'edits')]: { $each: history, $slice: -200 } } });
	await audit(user, line === 'reagent' ? 'arm_wax_fill.reagent_stage_edit' : 'arm_wax_fill.stage_edit', 'arm_wax_fill_calibrations', robotId, {
		line,
		mode: whole ? 'translate' : 'offsets',
		label,
		edits: moved,
		failed,
		cartLocationBefore: { x: rim.x, y: rim.y, z: rim.z },
		cartLocationAfter: cart
	});
	return { calibration: calibrationView(robotId, await ArmWaxFillCalibration.findById(robotId).lean(), line), applied: moved.length, failed, mode: whole ? 'translate' : 'offsets' };
}

/**
 * The arm's OT-2 has no deck, so its tip-calibrator point is the robot-keyed
 * TipCalibratorFixture row (`deckKey: null`) — the row loadCalibratorFixture
 * returns for a run with no deck binding, which is how the stage fill reads
 * cal_x / cal_y / z_cal. Approach XY+Z and the p20 probe Z (zCalWax); the
 * reagent probe Z is carried forward untouched.
 */
export async function saveStageCalibrator(
	user: User,
	robotId: string,
	input: { x: unknown; y: unknown; z: unknown; probeZ?: unknown; tipProfile?: unknown; zCalWax?: unknown; maxTipAdjust?: unknown }
): Promise<{ position: { x: number; y: number; z: number }; probeZ: number; tipProfile: TipProfile; maxTipAdjust: number | null }> {
	await connectDB();
	if (!robotId) throw new ArmWaxFillError('Save the setup (robot) first.');
	const x = num(input.x, 'calX');
	const y = num(input.y, 'calY');
	const z = num(input.z, 'Approach Z');
	if (plausibleZ(z) === undefined) throw new ArmWaxFillError(`Approach Z must be between ${CAL_Z_LIMITS.min} and ${CAL_Z_LIMITS.max} mm.`);
	if (x < 1 || y < 1) throw new ArmWaxFillError('calX / calY look untaught (below 1 mm) — jog onto the fixture and use "From live".');
	// Which tip's probe depth this is: the page sends the profile it teaches with
	// (the protocol on the robot decides — see stageTipProfile). Old callers that
	// only send zCalWax keep writing the p20's depth.
	const tipProfile: TipProfile = asTipProfile(input.tipProfile) ?? 'wax';
	const spec = TIP_PROFILE[tipProfile];
	const other = TIP_PROFILE[tipProfile === 'wax' ? 'reagent' : 'wax'];
	const rawProbe = input.probeZ ?? input.zCalWax;
	const prev = (await TipCalibratorFixture.findOne({ robotId, deckKey: null }).lean()) as any;
	let probeZ: number;
	if (rawProbe !== null && rawProbe !== undefined && String(rawProbe).trim() !== '') {
		const v = plausibleZ(Number(rawProbe));
		if (v === undefined) throw new ArmWaxFillError(`Probe Z must be between ${CAL_Z_LIMITS.min} and ${CAL_Z_LIMITS.max} mm.`);
		probeZ = v;
	} else {
		probeZ = plausibleZ(Number(prev?.[spec.zCalKey])) ?? spec.defaultZ;
	}
	// The daemon parks at the approach point and descends to Probe Z; a Probe Z above it
	// means the probe would run in the air above the prongs (2026-11-05).
	if (probeZ > z) throw new ArmWaxFillError(`Probe Z (${probeZ}) must be at or below Approach Z (${z}).`);
	let maxTipAdjust: number | null = prev?.maxTipAdjust ?? null;
	if (input.maxTipAdjust !== null && input.maxTipAdjust !== undefined && String(input.maxTipAdjust).trim() !== '') {
		const v = Number(input.maxTipAdjust);
		if (!Number.isFinite(v) || v < 0.3 || v > 12) throw new ArmWaxFillError('Max tip adjust must be 0.3–12 mm.');
		maxTipAdjust = v;
	}
	const now = new Date();
	await TipCalibratorFixture.updateOne(
		{ robotId, deckKey: null },
		{
			$set: { position: { x, y, z }, [spec.zCalKey]: probeZ, maxTipAdjust, capturedBy: opRef(user), capturedAt: now, deckLoadName: null },
			$setOnInsert: { _id: generateId(), robotId, deckKey: null, [other.zCalKey]: other.defaultZ }
		},
		{ upsert: true }
	);
	await audit(user, 'arm_wax_fill.calibrator', 'tip_calibrator_fixtures', robotId, {
		position: { x, y, z },
		tipProfile,
		[spec.zCalKey]: probeZ,
		maxTipAdjust,
		before: prev ? { position: prev.position, zCalWax: prev.zCalWax, zCalReagent: prev.zCalReagent, maxTipAdjust: prev.maxTipAdjust ?? null } : null
	});
	return { position: { x, y, z }, probeZ, tipProfile, maxTipAdjust };
}

/**
 * The cart's rotation on the stage. (No travel height any more: the pipette
 * goes all the way up before every move — see the header.)
 */
export async function saveStageGeometry(user: User, robotId: string, input: { rotationDeg: unknown }, line: StageLine = 'wax'): Promise<CalibrationView> {
	await connectDB();
	if (!robotId) throw new ArmWaxFillError('Save the setup (robot) first.');
	const rotationDeg = input.rotationDeg === null || String(input.rotationDeg).trim() === '' ? STAGE_ROTATION_DEFAULT_DEG : num(input.rotationDeg, 'Cart rotation');
	if (rotationDeg < -360 || rotationDeg > 360) throw new ArmWaxFillError('Cart rotation must be between −360° and 360°.');
	const prev = (await ArmWaxFillCalibration.findById(robotId).lean()) as any;
	await ArmWaxFillCalibration.updateOne(
		{ _id: robotId },
		{ $set: { stageRotationDeg: rotationDeg, updatedBy: opRef(user) }, $unset: { stageJumpHeightMm: '' } },
		{ upsert: true }
	);
	await audit(user, 'arm_wax_fill.stage_geometry', 'arm_wax_fill_calibrations', robotId, {
		rotationDeg,
		before: { rotationDeg: prev?.stageRotationDeg ?? null }
	});
	return calibrationView(robotId, await ArmWaxFillCalibration.findById(robotId).lean(), line);
}

// ── page load ────────────────────────────────────────────────────────────

export interface ProtocolView {
	opentronsProtocolId: string;
	protocolName: string;
	/** The protocol declares arm_cart_x/y/z, so the taught cart location is sent to it. */
	declaresCartLocation: boolean;
	/** The protocol declares the channel checkboxes (row_pattern_0/1/2), so Setup's channels are sent to it. */
	declaresChannels: boolean;
	/** The protocol declares vol_gate1…4, so Setup's gate volumes are sent to it. */
	declaresGateVolumes: boolean;
	/** Its aspirate_remainder default, µL (the arm line sends none, so this is what runs); null when it declares none. */
	aspirateRemainder: number | null;
	/** The protocol serves a whole loop in one run (declares cartridges + arm_scan_x/y/z — ARM-WAX-LOOP-B §5.3). */
	declaresLoop: boolean;
}

/** A stage protocol in the library the Wax fill tab can put on the arm's OT-2. */
export interface ProtocolOption {
	libraryId: string;
	protocolName: string;
	fileName: string;
	/** Its file is the robot's current wax-filling entry. */
	onRobot: boolean;
	lastDeployedAt: string | null;
	lastDeployedBy: string | null;
	/** First 8 hex of the row's sha256 — tells two rows of the same file name apart. */
	fileHash8: string;
	/** When the row was filed in the library. */
	addedAt: string | null;
}

export interface LoopCycleView {
	index: number;
	step: string;
	startedAt: string | null;
	endedAt: string | null;
	grabArmRunId: string | null;
	sweepRunId: string | null;
	barcode: string | null;
	waxRunId: string | null;
	opentronsRunId: string | null;
	opentronsRunFinalStatus: string | null;
	withdrawArmRunId: string | null;
	/** Fail route: the step that failed (FailRouteStep) and the arm run of the fail animation. */
	failedStep: string | null;
	failArmRunId: string | null;
	/** ARM-WAX-LOOP-B: the instruction seqs this cycle sent (scan / fill / skip) and when the protocol answered. */
	scanSeq: number | null;
	fillSeq: number | null;
	skipSeq: number | null;
	scanReadAt: string | null;
	filledAt: string | null;
	/** The withdraw play also carried the next cart's grab (one arm path); that cycle starts at 'scan'. */
	chainedGrab: boolean;
	/** The daemon's scan_at_pause command for this cycle's scan, when one was queued. */
	scanCommandId: string | null;
	/** The arm did not reach the end of this cycle's last play; Resume replays it only from the animation's start pose. */
	arrivalMiss: boolean;
	/** When the OT-2 confirmed its gantry home before each arm move (cycleHomeGantry). */
	gantryHomedForGrabAt: string | null;
	gantryHomedForWithdrawAt: string | null;
	gantryHomedForFailAt: string | null;
	error: string | null;
}

export interface LoopView {
	_id: string;
	robot: { _id: string; name: string };
	cartPosition: number;
	requestedRuns: number;
	completedRuns: number;
	/** Loops skipped by the fail route (the run continued). */
	skippedRuns: number;
	status: 'running' | 'completed' | 'stopped' | 'failed';
	/** The step the first cart started at (grab unless the operator chose otherwise). */
	startStep: StartStep;
	stopRequested: boolean;
	grabAnimation: AnimationRef | null;
	withdrawAnimation: AnimationRef | null;
	failAnimation: AnimationRef | null;
	cycles: LoopCycleView[];
	/** ARM-WAX-LOOP-B: the loop's ONE wax run + OT-2 run, the instruction channel, the run's end. */
	waxRunId: string | null;
	opentronsRunId: string | null;
	instructionSeq: number;
	pendingInstruction: { seq: number; cart: number; action: string; barcode: string | null } | null;
	ending: boolean;
	runFinished: boolean;
	/** Who drives the steps: 'browser' (the Run tab) or 'arm-pi'; driverNote = why not the Pi when it could not take it. */
	driver: 'browser' | 'arm-pi';
	driverNote: string | null;
	opentronsRunFinalStatus: string | null;
	error: string | null;
	startedBy: string | null;
	startedAt: string | null;
	endedAt: string | null;
}

const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : null);

export function loopView(d: any): LoopView {
	return {
		_id: String(d._id),
		startStep: ((START_STEPS as readonly string[]).includes(d.startStep) ? d.startStep : 'grab') as StartStep,
		robot: { _id: String(d.robot?._id ?? ''), name: d.robot?.name ?? '' },
		cartPosition: Number(d.cartPosition) || 1,
		requestedRuns: Number(d.requestedRuns) || 0,
		completedRuns: Number(d.completedRuns) || 0,
		skippedRuns: Number(d.skippedRuns) || 0,
		status: d.status,
		stopRequested: !!d.stopRequested,
		grabAnimation: animRef(d.grabAnimation),
		withdrawAnimation: animRef(d.withdrawAnimation),
		failAnimation: animRef(d.failAnimation),
		driver: d.driver === 'arm-pi' ? 'arm-pi' : 'browser',
		driverNote: d.driverNote ?? null,
		cycles: (d.cycles ?? []).map(
			(c: any): LoopCycleView => ({
				index: Number(c.index),
				step: c.step ?? 'grab',
				startedAt: iso(c.startedAt),
				endedAt: iso(c.endedAt),
				grabArmRunId: c.grabArmRunId ?? null,
				sweepRunId: c.sweepRunId ?? null,
				barcode: c.barcode ?? null,
				waxRunId: c.waxRunId ?? null,
				opentronsRunId: c.opentronsRunId ?? null,
				opentronsRunFinalStatus: c.opentronsRunFinalStatus ?? null,
				withdrawArmRunId: c.withdrawArmRunId ?? null,
				failedStep: c.failedStep ?? null,
				failArmRunId: c.failArmRunId ?? null,
				scanSeq: c.scanSeq ?? null,
				fillSeq: c.fillSeq ?? null,
				skipSeq: c.skipSeq ?? null,
				scanReadAt: iso(c.scanReadAt),
				filledAt: iso(c.filledAt),
				chainedGrab: !!c.chainedGrab,
				scanCommandId: c.scanCommandId ?? null,
				arrivalMiss: !!c.arrivalMiss,
				gantryHomedForGrabAt: iso(c.gantryHomedForGrabAt),
				gantryHomedForWithdrawAt: iso(c.gantryHomedForWithdrawAt),
				gantryHomedForFailAt: iso(c.gantryHomedForFailAt),
				error: c.error ?? null
			})
		),
		waxRunId: d.waxRunId ?? null,
		opentronsRunId: d.opentronsRunId ?? null,
		instructionSeq: Number(d.instructionSeq ?? 0),
		pendingInstruction: d.pendingInstruction?.action
			? { seq: Number(d.pendingInstruction.seq ?? 0), cart: Number(d.pendingInstruction.cart ?? 0), action: String(d.pendingInstruction.action), barcode: d.pendingInstruction.barcode ?? null }
			: null,
		ending: !!d.ending,
		runFinished: !!d.runFinished,
		opentronsRunFinalStatus: d.opentronsRunFinalStatus ?? null,
		error: d.error ?? null,
		startedBy: d.startedBy?.username ?? null,
		startedAt: iso(d.startedAt),
		endedAt: iso(d.endedAt)
	};
}

export async function getLoop(id: string): Promise<LoopView | null> {
	await connectDB();
	const d = await ArmWaxFillRun.findById(id).lean();
	return d ? loopView(d) : null;
}

export async function activeLoop(): Promise<LoopView | null> {
	await connectDB();
	const d = await ArmWaxFillRun.findOne({ status: 'running' }).sort({ createdAt: -1 }).lean();
	return d ? loopView(d) : null;
}

/** The robot's entry for a line's stage protocol: wax = its 'wax-filling' entry, reagent = its own ARM_REAGENT_PROTOCOL_TYPE entry. */
async function lineProtocolEntry(robotId: string, line: StageLine): Promise<any | null> {
	if (line === 'wax') return currentProtocolEntry(robotId, 'wax-filling');
	await connectDB();
	const robotDoc = (await OpentronsRobot.findById(robotId).select('protocols').lean()) as any;
	const entries = ((robotDoc?.protocols ?? []) as any[])
		.filter((p) => p.protocolType === ARM_REAGENT_PROTOCOL_TYPE && p.opentronsProtocolId)
		.sort((a, b) => new Date(a.createdAt ?? 0).getTime() - new Date(b.createdAt ?? 0).getTime());
	return entries[entries.length - 1] ?? null;
}

async function protocolFor(robotId: string | null, line: StageLine = 'wax'): Promise<ProtocolView | null> {
	if (!robotId) return null;
	const entry = await lineProtocolEntry(robotId, line);
	if (!entry) return null;
	const declared = new Set(((entry.parametersSchema ?? []) as any[]).map((p) => p?.variableName));
	const remainderDefault = ((entry.parametersSchema ?? []) as any[]).find((p) => p?.variableName === 'aspirate_remainder')?.default;
	const remainder = remainderDefault === null || remainderDefault === undefined ? NaN : Number(remainderDefault);
	const protocolName = entry.protocolName ?? (line === 'reagent' ? REAGENT_STAGE_FILE : 'wax-filling');
	return {
		opentronsProtocolId: String(entry.opentronsProtocolId),
		protocolName,
		declaresCartLocation: CART_LOCATION_RTPS.every((k) => declared.has(k)),
		declaresLoop: declared.has('cartridges') && ['arm_scan_x', 'arm_scan_y', 'arm_scan_z'].every((k) => declared.has(k)),
		declaresChannels: CHANNELS.every((c) => declared.has(c.rtp)),
		declaresGateVolumes: GATES.every((g) => declared.has(g.rtp)),
		aspirateRemainder: Number.isFinite(remainder) ? remainder : null
	};
}

/**
 * A gate no single aspiration can hold stops the stage protocol at its first
 * batch (plan_batches raises). The sentence to show, or null when every gate
 * fits — or when the protocol's remainder is not known.
 */
function gateTooBig(v: GateVolumes, protocol: Pick<ProtocolView, 'aspirateRemainder'> | null): string | null {
	if (!protocol || protocol.aspirateRemainder === null) return null;
	const usable = Math.round((MAX_PER_ASPIRATION_UL - protocol.aspirateRemainder) * 100) / 100;
	const big = GATES.find((g) => v[g.key] > usable + 1e-9);
	if (!big) return null;
	return `${big.label} is ${v[big.key]} µL, more than the ${usable} µL one aspiration holds (${MAX_PER_ASPIRATION_UL} µL pipette less the ${protocol.aspirateRemainder} µL remainder). Lower it in Setup.`;
}

/**
 * The stage protocols in the library (active wax-filling rows whose .py declares
 * arm_cart_x), never the old rehearsal, with whether each
 * is the file on the robot now and when it last went to this robot.
 */
export async function listStageProtocolOptions(robotId: string, current: ProtocolView | null): Promise<ProtocolOption[]> {
	await connectDB();
	// A stage .py filed under 'other' (the library API's default) is still offered; deploy files it under wax-filling.
	const rows = (await OpentronProtocol.find({ processType: { $in: ['wax-filling', 'other'] }, isActive: true })
		.select('_id protocolName fileName fileHash createdAt fileContent deployments.robotId deployments.deployedAt deployments.deployedBy updatedAt')
		.sort({ createdAt: -1 })
		.lean()) as any[];
	return rows
		.filter(
			(r) =>
				String(r.fileContent ?? '').includes(STAGE_MARKER) &&
				!String(r.fileContent).includes(REHEARSAL_MARKER) &&
				!String(r.fileContent).includes(REAGENT_STAGE_MARKER)
		)
		.map((r) => {
			const mine = ((r.deployments ?? []) as any[])
				.filter((d) => String(d.robotId) === String(robotId))
				.sort((a, b) => new Date(b.deployedAt ?? 0).getTime() - new Date(a.deployedAt ?? 0).getTime());
			const fileName = String(r.fileName ?? r.protocolName);
			return {
				libraryId: String(r._id),
				protocolName: String(r.protocolName ?? fileName),
				fileName,
				onRobot: !!current && current.protocolName === fileName,
				lastDeployedAt: iso(mine[0]?.deployedAt),
				lastDeployedBy: mine[0]?.deployedBy ?? null,
				fileHash8: String(r.fileHash ?? '').slice(0, 8),
				addedAt: iso(r.createdAt)
			};
		});
}

/**
 * File a stage .py in the library AS THE ONE ROW FOR THAT FILE NAME. The generic
 * library POST only ever inserts, so re-adding a corrected .py left the old row
 * active beside the new one; the picker then listed two identical names and the
 * old one was deployed again (2026-10-29, the rehearsal's RTP-description fix
 * never reached the robot). Here: a row with the same sha256 is reused, otherwise
 * a new row is created, and every OTHER active wax-filling / other row with the
 * same file name is archived (isActive false — its deployment history stays).
 */
export async function addStageProtocolToLibrary(
	user: User,
	input: { fileName: unknown; content: unknown }
): Promise<{ libraryId: string; reused: boolean; archived: string[]; fileHash8: string }> {
	await connectDB();
	const fileName = String(input.fileName ?? '').trim();
	const content = String(input.content ?? '');
	if (!/\.py$/i.test(fileName)) throw new ArmWaxFillError('Pick a .py file.');
	if (!content.trim()) throw new ArmWaxFillError(`${fileName} is empty.`);
	if (!content.includes(STAGE_MARKER)) throw new ArmWaxFillError(`${fileName} does not declare arm_cart_x/y/z — only a stage protocol goes in from here.`);
	if (content.includes(REAGENT_STAGE_MARKER)) throw new ArmWaxFillError(`${fileName} is the reagent stage protocol. It goes on the robot from the Stage page: pick Pipette Size p300.`);
	const fileHash = crypto.createHash('sha256').update(content).digest('hex');
	const same = (await OpentronProtocol.findOne({ fileHash, isActive: true }).select('_id').lean()) as any;
	let libraryId: string;
	let reused = false;
	if (same) {
		libraryId = String(same._id);
		reused = true;
	} else {
		libraryId = generateId();
		await OpentronProtocol.create({
			_id: libraryId,
			protocolName: fileName.replace(/\.py$/i, ''),
			description: 'Robot-arm stage protocol (added from the Wax fill tab)',
			processType: 'wax-filling',
			fileName,
			fileHash,
			fileContent: content,
			tags: [],
			uploadedBy: user.username
		});
	}
	const others = (await OpentronProtocol.find({
		_id: { $ne: libraryId },
		fileName,
		isActive: true,
		processType: { $in: ['wax-filling', 'other'] }
	})
		.select('_id fileHash')
		.lean()) as any[];
	const archived = others.map((o) => String(o._id));
	if (archived.length) {
		await OpentronProtocol.updateMany({ _id: { $in: archived } }, { $set: { isActive: false, lastModifiedBy: user.username } });
	}
	await audit(user, 'arm_wax_fill.library_replace', 'opentrons_protocols', libraryId, {
		fileName,
		fileHash,
		reused,
		archived: others.map((o) => ({ _id: String(o._id), fileHash: o.fileHash ?? null }))
	});
	return { libraryId, reused, archived, fileHash8: fileHash.slice(0, 8) };
}

/**
 * Put a stage protocol from the library on the arm's OT-2 and make it the
 * robot's wax-filling protocol. The Opentrons page's Deploy only writes the
 * library's deployments[] (what the run-start re-sync reads) and the Robots
 * page's upload only writes the robot's protocols[] (what this tab, the Stage
 * studio and cycleFill read); a fill needs both to agree, so this writes both.
 * Robot half over the server line (the queue on Vercel): the .py + the BIMS
 * labware it loads, then the on-robot analysis. The robot's entry is only
 * repointed when that analysis completed — a failed upload leaves the robot
 * on the protocol it had.
 */
export async function deployStageProtocol(user: User, rawLibraryId: unknown): Promise<{ protocol: ProtocolView; analysisStatus: string }> {
	await connectDB();
	const libraryId = String(rawLibraryId ?? '').trim();
	if (!libraryId) throw new ArmWaxFillError('Pick a protocol to deploy.');
	const settings = await getSettings();
	if (!settings.robotId) throw new ArmWaxFillError('Setup: pick the OT-2 the arm feeds first.');
	if (await activeLoop()) throw new ArmWaxFillError('A loop is running — stop it before changing the protocol on the robot.', 409);
	const robot = await getRobot(settings.robotId);
	if (!robot) throw new ArmWaxFillError('Robot not found.', 404);
	const row = (await OpentronProtocol.findById(libraryId).lean()) as any;
	if (!row || row.isActive === false || !['wax-filling', 'other'].includes(row.processType)) throw new ArmWaxFillError('That protocol is not an active wax-filling protocol in the library.', 404);
	const content = String(row.fileContent ?? '');
	if (!content.includes(STAGE_MARKER)) throw new ArmWaxFillError(`${row.protocolName} does not declare arm_cart_x/y/z — only a stage protocol can go on the arm's OT-2 from here.`);
	if (content.includes(REHEARSAL_MARKER)) throw new ArmWaxFillError(`${row.protocolName} is the old p300 rehearsal; only real fills run now.`);
	if (content.includes(REAGENT_STAGE_MARKER)) throw new ArmWaxFillError(`${row.protocolName} is the reagent stage protocol. It goes on the robot from the Stage page: pick Pipette Size p300.`);
	if (row.processType !== 'wax-filling') {
		// The run-start re-sync looks the robot's .py up under 'wax-filling'; a stage protocol filed as 'other' would never be found.
		await OpentronProtocol.updateOne({ _id: row._id }, { $set: { processType: 'wax-filling', lastModifiedBy: user.username } });
		await audit(user, 'arm_wax_fill.protocol_process_type', 'opentrons_protocols', String(row._id), { from: row.processType, to: 'wax-filling' });
	}
	const fileName = String(row.fileName ?? `${row.protocolName}.py`);
	const robotId = String(robot._id);

	const bundle = await assembleProtocolUpload(robot, fileName, content);
	let uploaded;
	try {
		uploaded = await uploadAssembledProtocol(robot, bundle);
	} catch (e) {
		throw new ArmWaxFillError(`Upload to ${robot.name} failed: ${e instanceof Error ? e.message : String(e)}`, 502);
	}
	const analysisStatus = uploaded.analysisStatus === 'completed' || uploaded.analysisStatus === 'failed' ? uploaded.analysisStatus : 'pending';
	const analysisErrors: string[] = uploaded.analysisErrors ?? [];
	// A run-time parameter the robot rejects (description over 100 characters, display
	// name over 30) can still leave the analysis 'completed' while silently dropping
	// every parameter declared after it (2026-11-19: the list stopped at
	// tiprack_refilled, losing the gate volumes and rack offsets). Refuse to point the
	// robot at it; it stays on the protocol it had.
	if (analysisStatus === 'completed') {
		const missing = missingDeclaredParams(content, uploaded.parametersSchema);
		if (missing.length) {
			throw new ArmWaxFillError(
				`${robot.name} did not take ${missing.length} run-time parameter${missing.length === 1 ? '' : 's'} of ${fileName} (${missing.slice(0, 6).join(', ')}${missing.length > 6 ? ', …' : ''}). Check each one's display name (30 characters) and description (100). The robot keeps its current protocol.`,
				422
			);
		}
	}

	// The library row: deployment history + (on a completed analysis) the requirements, as the Opentrons page's Deploy records them.
	const set: Record<string, unknown> = {};
	if (analysisStatus === 'completed') {
		set.parametersSchema = uploaded.parametersSchema ?? null;
		set.labwareRequired = ((uploaded.labwareDefinitions ?? []) as any[]).map((lw) => ({
			loadName: lw.loadName,
			displayName: lw.displayName ?? lw.loadName,
			slot: lw.location?.slotName,
			isCustom: lw.namespace !== 'opentrons'
		}));
		set.pipettesRequired = ((uploaded.pipettesRequired ?? []) as any[]).map((p) => ({ pipetteName: p.pipetteName, mount: p.mount }));
	}
	await OpentronProtocol.updateOne(
		{ _id: row._id },
		{
			$push: {
				deployments: {
					_id: generateId(),
					robotId,
					robotName: robot.name,
					opentronsProtocolId: uploaded.opentronsProtocolId,
					analysisStatus,
					analysisErrors,
					deployedAt: new Date(),
					deployedBy: user.username
				}
			},
			...(Object.keys(set).length ? { $set: set } : {})
		}
	);
	await AuditLog.create({
		_id: generateId(),
		tableName: 'opentrons_protocols',
		recordId: String(row._id),
		action: 'deploy',
		newData: { robotId, opentronsProtocolId: uploaded.opentronsProtocolId, analysisStatus, analysisErrors, line: 'queue', from: 'arm-wax-fill' },
		changedAt: new Date(),
		changedBy: user.username
	});

	// An analysis that 'completed' WITH errors is just as unusable as a failed
	// one: the run-start freshness gate refuses it ("protocol analysis completed
	// with errors"). Say so here, with the errors, instead of reporting success.
	if (analysisStatus !== 'completed' || analysisErrors.length) {
		const how = analysisStatus === 'failed' ? 'FAILED' : analysisStatus === 'completed' ? 'completed WITH ERRORS' : 'did not complete';
		throw new ArmWaxFillError(
			`${fileName} was uploaded to ${robot.name} but its analysis ${how}` +
				`${analysisErrors.length ? `: ${analysisErrors.join(' | ')}` : ''}. ` +
				`The robot keeps its previous wax-filling protocol${analysisStatus === 'completed' ? ' entry; fix the .py (or the labware it loads), add it to the library again and deploy' : ''}.`,
			502
		);
	}
	// The robot's own entry — what this tab, the Stage studio and cycleFill read.
	await recordResyncUpload(robotId, 'wax-filling', fileName, uploaded, user.username, `arm wax fill deploy (${user.username})`);
	await audit(user, 'arm_wax_fill.deploy_protocol', 'opentrons_robots', robotId, {
		libraryId: String(row._id),
		fileName,
		opentronsProtocolId: uploaded.opentronsProtocolId
	});
	const protocol = await protocolFor(robotId);
	if (!protocol) throw new ArmWaxFillError('Deployed, but the robot entry could not be read back.', 500);
	return { protocol, analysisStatus };
}

// ── Pipette Size: the stage protocol on the robot follows the picked size ──

/**
 * Whether the robot already holds the stage protocol a line runs, so picking that
 * Pipette Size needs no upload. Wax: its 'wax-filling' entry is a wax stage
 * protocol (whichever one the Wax Fill tab deployed is kept). Reagent: its own
 * entry is the reagent stage file THIS app ships, uploaded from the library row
 * of exactly that content. An upload happens once per protocol version; after
 * that every pick is instant.
 */
export async function stageProtocolReady(robotId: string, line: StageLine): Promise<boolean> {
	await connectDB();
	const entry = await lineProtocolEntry(robotId, line).catch(() => null);
	if (!entry || (entry.analysisStatus && entry.analysisStatus !== 'completed')) return false;
	const declared = new Set(((entry.parametersSchema ?? []) as any[]).map((p) => p?.variableName));
	if (line === 'wax') return declared.has(CART_LOCATION_RTPS[0]) && !declared.has('z_cal_p300') && !declared.has('reagent');
	if (entry.protocolName !== REAGENT_STAGE_FILE) return false;
	const fileHash = crypto.createHash('sha256').update(REAGENT_STAGE_PY).digest('hex');
	const row = (await OpentronProtocol.findOne({ fileHash, isActive: true }).select('deployments.robotId deployments.opentronsProtocolId').lean()) as any;
	return ((row?.deployments ?? []) as any[]).some((d) => String(d.robotId) === robotId && String(d.opentronsProtocolId) === String(entry.opentronsProtocolId));
}

/** The library row for the reagent stage file this app ships: reused by content, else filed as 'other' (never 'reagent-filling'). */
async function reagentStageLibraryRow(user: User): Promise<any> {
	const content = REAGENT_STAGE_PY;
	const fileHash = crypto.createHash('sha256').update(content).digest('hex');
	let row = (await OpentronProtocol.findOne({ fileHash, isActive: true }).lean()) as any;
	if (!row) {
		const _id = generateId();
		await OpentronProtocol.create({
			_id,
			protocolName: REAGENT_STAGE_FILE.replace(/\.py$/i, ''),
			description: 'Robot-arm stage protocol, reagents (put on the robot by the Stage page, Pipette Size p300)',
			processType: 'other',
			fileName: REAGENT_STAGE_FILE,
			fileHash,
			fileContent: content,
			tags: ['arm-reagent-stage'],
			uploadedBy: user.username
		});
		row = await OpentronProtocol.findById(_id).lean();
		// Older versions of the same file are archived (their deployment history stays).
		const older = (await OpentronProtocol.find({ _id: { $ne: _id }, fileName: REAGENT_STAGE_FILE, isActive: true }).select('_id').lean()) as any[];
		if (older.length) await OpentronProtocol.updateMany({ _id: { $in: older.map((o) => o._id) } }, { $set: { isActive: false, lastModifiedBy: user.username } });
		await audit(user, 'arm_wax_fill.library_reagent_stage', 'opentrons_protocols', _id, { fileName: REAGENT_STAGE_FILE, fileHash, archived: older.map((o) => String(o._id)) });
	}
	return row;
}

/**
 * Upload the reagent stage protocol to the arm's OT-2 and point the robot's own
 * ARM_REAGENT_PROTOCOL_TYPE entry at it. Same checks as deployStageProtocol: a
 * dropped run-time parameter or an analysis with errors leaves the robot as it was.
 */
async function deployReagentStageProtocol(user: User, robot: any): Promise<void> {
	const robotId = String(robot._id);
	const row = await reagentStageLibraryRow(user);
	const content = String(row.fileContent ?? REAGENT_STAGE_PY);
	const bundle = await assembleProtocolUpload(robot, REAGENT_STAGE_FILE, content);
	let uploaded;
	try {
		uploaded = await uploadAssembledProtocol(robot, bundle);
	} catch (e) {
		throw new ArmWaxFillError(`Upload to ${robot.name} failed: ${e instanceof Error ? e.message : String(e)}`, 502);
	}
	const analysisStatus = uploaded.analysisStatus === 'completed' || uploaded.analysisStatus === 'failed' ? uploaded.analysisStatus : 'pending';
	const analysisErrors: string[] = uploaded.analysisErrors ?? [];
	if (analysisStatus === 'completed') {
		const missing = missingDeclaredParams(content, uploaded.parametersSchema);
		if (missing.length) {
			throw new ArmWaxFillError(`${robot.name} did not take ${missing.length} run-time parameter${missing.length === 1 ? '' : 's'} of ${REAGENT_STAGE_FILE} (${missing.slice(0, 6).join(', ')}).`, 422);
		}
	}
	await OpentronProtocol.updateOne(
		{ _id: row._id },
		{
			$push: {
				deployments: {
					_id: generateId(),
					robotId,
					robotName: robot.name,
					opentronsProtocolId: uploaded.opentronsProtocolId,
					analysisStatus,
					analysisErrors,
					deployedAt: new Date(),
					deployedBy: user.username
				}
			},
			...(analysisStatus === 'completed' ? { $set: { parametersSchema: uploaded.parametersSchema ?? null } } : {})
		}
	);
	await AuditLog.create({
		_id: generateId(),
		tableName: 'opentrons_protocols',
		recordId: String(row._id),
		action: 'deploy',
		newData: { robotId, opentronsProtocolId: uploaded.opentronsProtocolId, analysisStatus, analysisErrors, line: 'queue', from: 'arm-stage-pipette-size' },
		changedAt: new Date(),
		changedBy: user.username
	});
	if (analysisStatus !== 'completed' || analysisErrors.length) {
		throw new ArmWaxFillError(
			`${REAGENT_STAGE_FILE} was uploaded to ${robot.name} but its analysis ${analysisStatus === 'failed' ? 'FAILED' : analysisStatus === 'completed' ? 'completed WITH ERRORS' : 'did not complete'}` +
				`${analysisErrors.length ? `: ${analysisErrors.join(' | ')}` : ''}. The robot keeps what it had.`,
			502
		);
	}
	const before = await lineProtocolEntry(robotId, 'reagent');
	await OpentronsRobot.updateOne({ _id: robotId }, { $pull: { protocols: { protocolType: ARM_REAGENT_PROTOCOL_TYPE } } });
	await OpentronsRobot.updateOne(
		{ _id: robotId },
		{
			$push: {
				protocols: {
					_id: generateId(),
					opentronsProtocolId: uploaded.opentronsProtocolId,
					protocolName: REAGENT_STAGE_FILE,
					protocolType: ARM_REAGENT_PROTOCOL_TYPE,
					parametersSchema: uploaded.parametersSchema ?? null,
					analysisStatus: uploaded.analysisStatus,
					labwareDefinitions: uploaded.labwareDefinitions ?? null,
					pipettesRequired: uploaded.pipettesRequired ?? null,
					uploadedBy: `arm stage pipette size (${user.username})`,
					createdAt: new Date(),
					updatedAt: new Date()
				}
			}
		}
	);
	await audit(user, 'arm_wax_fill.deploy_reagent_protocol', 'opentrons_robots', robotId, {
		libraryId: String(row._id),
		fileName: REAGENT_STAGE_FILE,
		opentronsProtocolId: uploaded.opentronsProtocolId,
		before: before?.opentronsProtocolId ?? null
	});
}

/**
 * Stage page, Pipette Size picked: make sure the robot holds the stage protocol
 * of that size's fill (p20 = wax, p300 = reagent), uploading it only when it is
 * not there yet. Never while a loop runs.
 */
export async function ensureStageProtocol(user: User, rawSize: unknown): Promise<{ line: StageLine; uploaded: boolean; protocolName: string | null }> {
	await connectDB();
	if (rawSize !== 'p20' && rawSize !== 'p300') throw new ArmWaxFillError('Pipette Size must be p20 or p300.');
	const size = rawSize as PipetteSize;
	const line: StageLine = size === 'p300' ? 'reagent' : 'wax';
	const settings = await getSettings();
	if (!settings.robotId) throw new ArmWaxFillError('Setup: pick the OT-2 the arm feeds first.');
	const robotId = settings.robotId;
	if (await stageProtocolReady(robotId, line)) {
		return { line, uploaded: false, protocolName: (await protocolFor(robotId, line))?.protocolName ?? null };
	}
	if (await activeLoop()) throw new ArmWaxFillError('A loop is running. Stop it before the protocol on the robot changes.', 409);
	const robot = await getRobot(robotId);
	if (!robot) throw new ArmWaxFillError('Robot not found.', 404);
	if (line === 'reagent') {
		await deployReagentStageProtocol(user, robot);
	} else {
		// The newest wax stage protocol in the library, else the one this app ships.
		const options = await listStageProtocolOptions(robotId, null);
		const libraryId = options[0]?.libraryId ?? (await addStageProtocolToLibrary(user, { fileName: WAX_STAGE_FILE, content: WAX_STAGE_PY })).libraryId;
		await deployStageProtocol(user, libraryId);
	}
	return { line, uploaded: true, protocolName: (await protocolFor(robotId, line))?.protocolName ?? null };
}

/** Why a loop cannot start yet (empty = ready) and softer notes. */
export function readiness(
	settings: SettingsView,
	calibration: CalibrationView | null,
	protocol: ProtocolView | null,
	active: LoopView | null,
	robotConflict: string | null
): { blocking: string[]; notes: string[] } {
	const blocking: string[] = [];
	const notes: string[] = [];
	// The stage protocol (arm_cart_x/y/z declared) fills the taught point and loads
	// no deck; only the legacy carriage protocol needs a deck + deck position.
	const stage = !!protocol?.declaresCartLocation;
	if (!settings.robotId) blocking.push('Setup: pick the OT-2 the arm feeds.');
	if (!settings.grabAnimation) blocking.push('Animations: choose the grab animation.');
	if (!settings.withdrawAnimation) blocking.push('Animations: choose the withdraw animation.');
	if (!settings.failAnimation) blocking.push('Animations: choose the fail animation (plays instead of the fill when the scan fails; it may be the withdraw animation).');
	if (settings.robotId && !protocol) {
		blocking.push(
			'The robot has no wax-filling protocol uploaded — upload protocols/Wax_Filling_GEN7_ArmStage.py on /opentrons (Robots → Protocols, process wax-filling) and deploy it to this robot first.'
		);
	}
	if (settings.robotId && !calibration?.scanPosition) blocking.push('Calibration: teach the scan position (the run itself goes there to scan; it is sent as arm_scan_x/y/z).');
	if (settings.robotId && protocol && !stage) {
		blocking.push(
			`${protocol.protocolName} is the carriage protocol — the arm line runs one stage protocol per loop. Add the current Wax_Filling_GEN7_ArmStage.py to the library and deploy it to this robot.`
		);
	}
	if (settings.robotId && stage && !protocol?.declaresLoop) {
		blocking.push(
			`${protocol?.protocolName} predates the one-run-per-loop fill (no cartridges / arm_scan_x RTPs). Add the current Wax_Filling_GEN7_ArmStage.py to the library and deploy it to this robot.`
		);
	}
	if (settings.robotId && stage) {
		const cl = calibration?.cartLocation ?? null;
		if (!cl) blocking.push('Stage calibration: teach the cart location — pick up a tip, calibrate it, jog onto the rim of the first wax hole, save (the protocol reads arm_cart_x/y/z).');
		else if (!cl.tipAdjust) blocking.push('Stage calibration: the cart location was taught without a probed tip. Teach it again (pick up a tip, calibrate it, then save) so it is tip-neutral, as the fill expects.');
		else if (/p300/i.test(calibration?.pipetteName ?? ''))
			blocking.push(`Stage calibration: the cart location was taught with the p300 (${calibration?.pipetteName}). Teach it again with the p20.`);
		if (cl && !calibration?.dispenseDepth) blocking.push('Stage calibration: teach the dispense depth — jog the tip to the height it should dispense at over the first wax hole and save it.');
		if (cl?.tipAdjust && calibration?.dispenseDepth) {
			notes.push(
				`The stage protocol fills the taught cart location (tip-neutral; cart rotation ${calibration.stageRotationDeg}°), dispensing ` +
					`${Math.abs(calibration.dispenseDepth.mm)} mm ${calibration.dispenseDepth.mm >= 0 ? 'below' : 'above'} the rim. The pipette goes all the way up before every move between the tip rack, the calibrator, the tube and the cart. No deck or deck position is used.`
			);
		}
	} else if (settings.robotId && protocol) {
		if (!calibration?.cartLocation) notes.push(`Cart location is not taught. The current protocol does not read it; it fills deck position ${settings.cartPosition} from the deck calibration.`);
		else notes.push(`The current protocol does not declare arm_cart_x/y/z, so the taught cart location is kept but not sent; it fills deck position ${settings.cartPosition}. Upload protocols/Wax_Filling_GEN7_ArmStage.py to fill the stage.`);
	}
	if (settings.robotId && settings.scanPresenceOnly) {
		notes.push(
			'Setup: BARCODE PRESENT ONLY — the scan only asks whether a barcode is there (the cart\'s status, bucket or existence in the system is NOT checked, and nothing is looked up or changed); only a read of nothing takes the fail route. ' +
				'Wax IS dispensed, but no cart is put on the wax run, drawn from its bucket or recorded as wax-filled. Untick it in Setup for a production fill.'
		);
	}
	if (settings.robotId) {
		notes.push(
			'One OT-2 run and ONE tip serve the whole loop: the protocol takes the tip, probes it once, and between carts parks it in the wax tube (the wax stays warm) and pauses. ' +
				'The arm plays only while the robot reports that pause (ARM PARKED) or an announcement that it is clear; the run leaves the tube only after the arm has settled and arrived, and never goes over the stage while the arm moves. ' +
				'The withdraw starts as soon as the protocol announces the cart\'s final row filled (ARM FILLED, stage protocols of 2026-11-05 or later), while the OT-2 is still on its way to the tube.'
		);
		const on = CHANNELS.filter((c) => settings.channels[c.key]);
		if (!on.length) blocking.push('Setup: tick at least one channel (C, B or A) to fill.');
		else if (protocol?.declaresChannels)
			notes.push(`Channels ${on.map((c) => c.label).join(', ')}: ${on.length} row${on.length === 1 ? '' : 's'} of 4 holes per cart${on.length < 3 ? ` — the other row${on.length === 2 ? '' : 's'} skipped, ${on.length} tube trip${on.length === 1 ? '' : 's'} instead of 3` : ''}.`);
		else if (protocol && on.length < 3)
			notes.push(`Channels: the protocol on the robot predates the channel checkboxes and fills all 3 rows; add the current stage .py to the library and deploy it to fill only ${on.map((c) => c.label).join(', ')}.`);
		if (protocol) {
			const tooBig = gateTooBig(settings.gateVolumes, protocol);
			if (tooBig) blocking.push(`Setup: ${tooBig}`);
			else if (protocol.declaresGateVolumes) {
				const trips = protocol.aspirateRemainder === null ? 1 : tripsPerRow(settings.gateVolumes, protocol.aspirateRemainder);
				notes.push(
					`Wax per gate (1 to 4): ${gateVolumesText(settings.gateVolumes)} µL — ${rowTotalUl(settings.gateVolumes)} µL per row${trips > 1 ? `, more than one aspiration holds: ${trips} tube trips per row` : ''}.`
				);
			} else notes.push('Wax per gate: the protocol on the robot does not declare the gate volumes and fills with its own.');
		}
		notes.push(
			'The arm\'s FIRST grab waits for the OT-2 to report a successful tip calibration (ARM CALIBRATED). A probe that finds no tip pauses the run (NO TIP DETECTED) and the arm stays where it is until a tip is on and calibrated.'
		);
		if (settings.chainGrab) notes.push('Between carts the withdraw and the next grab play as one arm path; the OT-2 is parked in the wax throughout.');
		notes.push('After every arm play the arm is read against the animation\'s last pose; if it did not get there the loop stops where it is and the OT-2 is not moved.');
	}
	if (settings.failAnimation)
		notes.push(
			`If the scan fails — ${scanPresenceOnly(settings) ? 'nothing read (Accept Any Barcode, Record Nothing is on)' : 'nothing read, or the cart is not a backed cart'} — the fail animation "${settings.failAnimation.name ?? ''}" plays instead of the fill; that loop is skipped and the run continues with the next cart.`
		);
	if (active) blocking.push(`A loop is already running (started ${active.startedAt ? new Date(active.startedAt).toLocaleString() : ''}).`);
	if (robotConflict) blocking.push(conflictLine(robotConflict));
	return { blocking, notes };
}

/** The readiness line for a run holding the robot (the page puts the wax run's Cancel on it). */
const conflictLine = (robotConflict: string) => `${robotConflict} (Robots page)`;

/** The wax run that blocks a start, for the blocking line's Cancel button and its confirm. */
export interface BlockingRunView {
	runId: string;
	status: string;
	/** The readiness.blocking line this run produces. */
	line: string;
	operator: string | null;
	startedAt: string | null;
	carts: number;
	/** Left by a loop of this line (it ended without closing its run), else started on the Robots page. */
	armLine: boolean;
}

/**
 * What the teach panel needs to pick up and probe a tip the way the Deck
 * Calibration Studio does: the p20 rack to press from, the next fresh rack
 * position, and this robot's tip-calibrator point (approach height + probe Z).
 */
export interface TeachAid {
	/**
	 * The tip the page picks up, probes and teaches with — decided by the
	 * stage fill: 'wax' = the p20 and its 20 µL rack. The probe Z below is that tip's.
	 */
	tipProfile: TipProfile;
	/** 'p20' | 'p300' — for labels. */
	pipette: string;
	/** The rack's tip volume, µL — for labels. */
	tipUl: number;
	/** Which fixture field this tip's probe Z lives in. */
	zCalKey: 'zCalWax' | 'zCalReagent';
	/** The mount to open the run on, unless the operator picks the other. */
	defaultMount: 'left' | 'right';
	tiprackLoadName: string;
	nextTipWell: string;
	nextTipSource: string;
	calibrator: { x: number; y: number; approachZ: number; probeZ: number; source: string; maxTipAdjust: number | null; taughtAt: string | null; taughtBy: string | null };
	/** Whether the robot's current wax-filling protocol declares the per-hole hole_NN_dx/dy/dz RTPs. */
	protocolDeclaresHoleOffsets: boolean;
}

/** The Stage Calibration Studio teaches with the stage fill's tip: the p20 / wax tip. */
export function stageTipProfile(_protocol: ProtocolView | null): TipProfile {
	return 'wax';
}

/** The Stage calibration tab's checklist: what the stage protocol needs from this OT-2, and what is taught. */
export function stageChecklist(calibration: CalibrationView | null, protocol: ProtocolView | null, line: StageLine = 'wax'): { key: string; label: string; ok: boolean; detail: string }[] {
	const cl = calibration?.cartLocation ?? null;
	const dd = calibration?.dispenseDepth ?? null;
	if (line === 'reagent') {
		return [
			{ key: 'protocol', label: 'Reagent Stage Protocol', ok: !!protocol?.declaresCartLocation, detail: protocol?.protocolName ?? 'Not on the robot.' },
			{ key: 'scan', label: 'Scan Position', ok: !!calibration?.scanPosition, detail: calibration?.scanPosition ? `x ${calibration.scanPosition.x} · y ${calibration.scanPosition.y} · z ${calibration.scanPosition.z}` : 'Not taught.' },
			{
				key: 'cart',
				label: 'First Reagent Well',
				ok: !!cl?.tipAdjust && !calibration?.cartLocationDerived,
				detail: !cl ? 'Not taught.' : calibration?.cartLocationDerived ? 'Placed from the first wax hole.' : `x ${cl.x} · y ${cl.y} · z ${cl.z}`
			},
			{ key: 'depth', label: 'Dispense Depth', ok: !!dd, detail: dd ? `${Math.abs(dd.mm)} mm ${dd.mm >= 0 ? 'below' : 'above'} the rim` : 'Not taught.' }
		];
	}
	return [
		{
			key: 'protocol',
			label: 'Stage protocol on the robot',
			ok: !!protocol?.declaresCartLocation,
			detail: !protocol
				? 'No wax-filling protocol — upload protocols/Wax_Filling_GEN7_ArmStage.py on /opentrons and deploy it to this robot.'
				: protocol.declaresCartLocation
					? protocol.protocolName
					: `${protocol.protocolName} is the carriage protocol (no arm_cart_x/y/z) — upload Wax_Filling_GEN7_ArmStage.py to this robot.`
		},
		{
			key: 'scan',
			label: 'Scan position (no tip)',
			ok: !!calibration?.scanPosition,
			detail: calibration?.scanPosition ? `x ${calibration.scanPosition.x} · y ${calibration.scanPosition.y} · z ${calibration.scanPosition.z}` : 'Where the gantry scanner reads the cart. Taught with no tip on.'
		},
		{
			key: 'cart',
			label: 'Cart location (first wax hole rim, tip-neutral)',
			ok: !!cl?.tipAdjust,
			detail: !cl ? 'Pick up + calibrate a tip, jog the tip end onto the rim of the first wax hole, save.' : cl.tipAdjust ? `x ${cl.x} · y ${cl.y} · z ${cl.z} (probe ${cl.tipAdjust.x}, ${cl.tipAdjust.y})` : 'Taught without a probed tip — teach again with one.'
		},
		{
			key: 'depth',
			label: 'Dispense depth',
			ok: !!dd,
			detail: dd ? `${Math.abs(dd.mm)} mm ${dd.mm >= 0 ? 'below' : 'above'} the rim (tip end at z ${cl ? (cl.z - dd.mm).toFixed(2) : '?'})` : 'Jog the tip to the height it should dispense at over the first hole and save; without it the protocol hovers 1 mm above the rim.'
		}
	];
}

/** One fill's half of the Stage page: what is taught, the protocol on the robot, the tip, the Dry Fill. */
export interface StageLineView {
	line: StageLine;
	calibration: CalibrationView | null;
	protocol: ProtocolView | null;
	/** The robot already holds this fill's stage protocol: picking its size uploads nothing. */
	protocolReady: boolean;
	teach: TeachAid | null;
	dryFill: DryFillView;
	checklist: { key: string; label: string; ok: boolean; detail: string }[];
}

async function stageLineView(robotId: string | null, line: StageLine): Promise<StageLineView> {
	const tube = line === 'reagent' ? REAGENT_DRY_FILL_TUBE : DRY_FILL_TUBE;
	if (!robotId) {
		return { line, calibration: null, protocol: null, protocolReady: false, teach: null, dryFill: { plan: null, why: 'No OT-2 is chosen.', tube }, checklist: stageChecklist(null, null, line) };
	}
	const [calibration, protocol, protocolReady] = await Promise.all([
		getCalibration(robotId, line),
		protocolFor(robotId, line).catch(() => null),
		stageProtocolReady(robotId, line).catch(() => false)
	]);
	const teach = await teachAid(robotId, line === 'reagent' ? 'reagent' : 'wax', calibration, line).catch((): TeachAid | null => null);
	const dryFill = line === 'reagent' ? await reagentDryFillPlanFor(robotId, protocol, calibration) : await dryFillPlanFor(robotId, protocol, calibration);
	return { line, calibration, protocol, protocolReady, teach, dryFill, checklist: stageChecklist(calibration, protocol, line) };
}

/**
 * Everything the Stage calibration tab shows for the OT-2 the arm feeds. Both
 * fills come down at once: the page holds no Pipette Size until the operator
 * picks one (every visit), then shows that fill's half.
 */
export async function loadStageCalibration() {
	await connectDB();
	const settings = await getSettings();
	const robotId = settings.robotId;
	const [robots, active, wax, reagent] = await Promise.all([
		OpentronsRobot.find({ isActive: { $ne: false } }).select('_id name').sort({ name: 1 }).lean(),
		activeLoop(),
		stageLineView(robotId, 'wax'),
		stageLineView(robotId, 'reagent')
	]);
	const robotName: string | null = (robots as any[]).find((r) => String(r._id) === robotId)?.name ?? null;
	// The Run page's robot bar (menu, health, Identify / Lights / Home / Recover) sits on this page too.
	const health: RobotHealth | null = robotId
		? ((await getRobotsHealth([{ _id: robotId, name: robotName }]).catch(() => ({}) as Record<string, RobotHealth>))[robotId] ?? null)
		: null;
	// The arm Pi's cable link to that robot (2026-11-06), the same chip as the Run tab.
	const link = robotId ? await armLinkFor({ _id: robotId, name: robotName ?? undefined }).catch(() => null) : null;
	return {
		robotId,
		robotName,
		health,
		link,
		robots: (robots as any[]).map((r) => ({ _id: String(r._id), name: r.name ?? String(r._id) })),
		scannerDeviceId: scannerDeviceIdForRobot(robotName),
		loopRunning: !!active,
		lines: { wax, reagent } as Record<StageLine, StageLineView>
	};
}

export interface DryFillView {
	plan: DryFillPlan | null;
	/** Why there is no plan (shown on the button). */
	why: string | null;
	/** The rack the plan's tubes are in (slot 10) and its default tube. */
	tube: { loadName: string; slot: string; well: string };
}

/**
 * Dry Fill All Wells for the reagent fill: one cart by the reagent stage
 * protocol's own defaults (rows, reagents, volume per well, tube floor) and the
 * standard 24-tube rack's labware depth. Nothing of the normal reagent fill is
 * read: its fixture settings and rack offsets belong to that line.
 */
async function reagentDryFillPlanFor(robotId: string, protocol: ProtocolView | null, calibration: CalibrationView | null): Promise<DryFillView> {
	const none = (why: string): DryFillView => ({ plan: null, why, tube: REAGENT_DRY_FILL_TUBE });
	if (!protocol) return none('The reagent stage protocol is not on the robot.');
	if (!calibration?.cartLocation) return none('Teach the first hole first.');
	try {
		const entry = await lineProtocolEntry(robotId, 'reagent');
		const schema = ((entry?.parametersSchema ?? []) as any[]).filter((p) => p?.variableName);
		const def = (k: string): unknown => schema.find((p) => p.variableName === k)?.default;
		const num = (k: string, fallback: number) => {
			const v = Number(def(k));
			return Number.isFinite(v) ? v : fallback;
		};
		const on = (k: string) => def(k) !== false;
		const rows = CHANNELS.filter((c) => on(c.rtp)).map((c) => c.label.match(/row (\w)/)?.[1] ?? '');
		const fillRows = rows.length ? rows : ['X', 'W', 'V'];
		const lw = await resolveLabwareForRobot(REAGENT_DRY_FILL_TUBE.loadName, { robotId, slot: REAGENT_DRY_FILL_TUBE.slot });
		const depth = Number((lw.definition as any)?.wells?.[REAGENT_DRY_FILL_TUBE.well]?.depth);
		if (!Number.isFinite(depth) || depth <= 0) return none(`The ${REAGENT_DRY_FILL_TUBE.loadName} definition has no ${REAGENT_DRY_FILL_TUBE.well} depth.`);
		const plan = planReagentDryFill({
			wells: STAGE_LINE_SPEC.reagent.names.filter((n) => fillRows.includes(n.replace(/\d+$/, ''))),
			reagents: ['well_2', 'well_3', 'well_4', 'well_5'].filter(on),
			wellVolume: num('well_volume', REAGENT_RECIPE.wellVolume),
			minTipClearanceMm: num('min_tip_clearance', 1.5),
			tubeDepthMm: depth
		});
		return { plan, why: null, tube: REAGENT_DRY_FILL_TUBE };
	} catch (e) {
		return none(e instanceof Error ? e.message : String(e));
	}
}

/**
 * Stage Calibration's Dry Fill All Holes: the stage protocol's fill of one cart
 * at all 12 holes, built from the run-time parameters the robot's own protocol
 * would run with (its vol_gate / aspirate_remainder defaults, the fixture's
 * min_tip_clearance as a run start injects it) and the wax tube's labware depth.
 * The page plays it in its Jog run on the tip already on (rebuilt 2026-11-06).
 */
async function dryFillPlanFor(robotId: string, protocol: ProtocolView | null, calibration: CalibrationView | null): Promise<DryFillView> {
	const none = (why: string): DryFillView => ({ plan: null, why, tube: DRY_FILL_TUBE });
	if (!protocol) return none('No stage protocol is on the robot.');
	if (!calibration?.cartLocation) return none('Teach the first hole first.');
	try {
		const entry = await currentProtocolEntry(robotId, 'wax-filling');
		const schema = ((entry?.parametersSchema ?? []) as any[]).filter((p) => p?.variableName);
		const def = (k: string): number | null => {
			const v = Number(schema.find((p) => p.variableName === k)?.default);
			return Number.isFinite(v) ? v : null;
		};
		const injected = await calibrationRtpValues(robotId, 'wax-filling', schema);
		// The volumes a loop sends (Setup's); the .py's own when it declares none to send.
		const sent = protocol.declaresGateVolumes ? (await getSettings()).gateVolumes : null;
		const gates = sent ? GATES.map((g) => sent[g.key]) : [def('vol_gate1'), def('vol_gate2'), def('vol_gate3'), def('vol_gate4')];
		const remainder = def('aspirate_remainder');
		const clearance = typeof injected.min_tip_clearance === 'number' ? injected.min_tip_clearance : def('min_tip_clearance');
		if (gates.some((g) => g === null) || remainder === null || clearance === null) {
			return none('The protocol on the robot does not declare the gate volumes, aspirate remainder and tube floor.');
		}
		const lw = await resolveLabwareForRobot(DRY_FILL_TUBE.loadName, { robotId, slot: DRY_FILL_TUBE.slot });
		const depth = Number((lw.definition as any)?.wells?.[DRY_FILL_TUBE.well]?.depth);
		if (!Number.isFinite(depth) || depth <= 0) return none(`The ${DRY_FILL_TUBE.loadName} definition has no ${DRY_FILL_TUBE.well} depth.`);
		const plan = planDryFill({
			holes: stageTargets(0, 0, 0).map((h) => ({ name: h.name, gate: h.gate })),
			gateVolumes: { 1: gates[0]!, 2: gates[1]!, 3: gates[2]!, 4: gates[3]! },
			aspirateRemainder: remainder,
			minTipClearanceMm: clearance,
			tubeDepthMm: depth
		});
		return { plan, why: null, tube: DRY_FILL_TUBE };
	} catch (e) {
		return none(e instanceof Error ? e.message : String(e));
	}
}

/** One Dry Fill All Holes on the Stage Calibration page: its start and how it ended. */
export async function recordDryFill(user: User, robotId: string, input: { event: unknown; detail?: unknown }): Promise<void> {
	await connectDB();
	const event = String(input.event ?? '');
	if (!['start', 'done', 'stopped', 'failed'].includes(event)) throw new ArmWaxFillError('Dry Fill event must be start, done, stopped or failed.');
	await audit(user, `arm_wax_fill.dry_fill_${event}`, 'opentrons_robots', robotId, { detail: String(input.detail ?? '').slice(0, 500) || null });
}

async function teachAid(robotId: string, profile: TipProfile, calibration: CalibrationView | null, line: StageLine = 'wax'): Promise<TeachAid> {
	const spec = TIP_PROFILE[profile];
	const [cal, tip, entry] = await Promise.all([
		resolveCalibratorPoint(robotId, profile, {}),
		nextStudioTipWell(robotId, profile),
		lineProtocolEntry(robotId, line).catch(() => null)
	]);
	const declared = new Set(((entry?.parametersSchema ?? []) as any[]).map((p) => p?.variableName));
	// Mount: the one the cart was last taught on if that was this tip, else where
	// the fleet normally carries it (wax p20 right, reagent p300 left). The run
	// discovers whatever is really on the mount; the page warns on a mismatch.
	const taughtWithThisTip = new RegExp(spec.pipette, 'i').test(calibration?.pipetteName ?? '');
	const defaultMount: 'left' | 'right' = taughtWithThisTip && calibration ? calibration.pipetteMount : profile === 'wax' ? 'right' : 'left';
	return {
		tipProfile: profile,
		pipette: spec.pipette,
		tipUl: profile === 'wax' ? 20 : 200,
		zCalKey: spec.zCalKey,
		defaultMount,
		tiprackLoadName: spec.loadName,
		nextTipWell: tip.well,
		nextTipSource: tip.source,
		calibrator: {
			x: cal.point.x,
			y: cal.point.y,
			// The fixture's `position.z` is the approach (park) height; the Studio
			// falls back to 38.5 when none is taught. The probe Z is the point's z.
			approachZ: plausibleZ(cal.fixture?.position?.z) ?? 38.5,
			probeZ: cal.point.z,
			source: cal.source,
			maxTipAdjust: typeof cal.fixture?.maxTipAdjust === 'number' ? cal.fixture.maxTipAdjust : null,
			taughtAt: iso(cal.fixture?.capturedAt),
			taughtBy: cal.fixture?.capturedBy?.username ?? null
		},
		protocolDeclaresHoleOffsets: declared.has('hole_01_dx') && declared.has('hole_12_dz')
	};
}

export async function loadArmWaxFill() {
	await connectDB();
	const settings = await getSettings();
	const [robots, moveSets, sequences, calibration, protocol, active, recent, robotConflict] = await Promise.all([
		OpentronsRobot.find({ isActive: { $ne: false } }).select('_id name').sort({ name: 1 }).lean(),
		listMoveSets().catch(() => []),
		listSequences().catch(() => []),
		getCalibration(settings.robotId),
		protocolFor(settings.robotId).catch(() => null),
		activeLoop(),
		ArmWaxFillRun.find({ status: { $ne: 'running' } }).sort({ createdAt: -1 }).limit(8).lean(),
		settings.robotId ? findRobotConflict(settings.robotId).catch(() => null) : Promise.resolve(null)
	]);
	// A wax run holding the robot with no loop running can be cancelled from this page
	// (2026-11-09); a running loop's own run ends with STOP RUN, a reagent run on its page.
	let blockingRun: BlockingRunView | null = null;
	if (robotConflict?.kind === 'wax' && !active) {
		const run = (await WaxFillingRun.findById(robotConflict.runId).select('operator setupTimestamp runStartTime cartridgeIds armWaxFill').lean().catch(() => null)) as any;
		blockingRun = {
			runId: robotConflict.runId,
			status: robotConflict.status,
			line: conflictLine(robotConflict.message),
			operator: run?.operator?.username ?? null,
			startedAt: iso(run?.runStartTime ?? run?.setupTimestamp),
			carts: (run?.cartridgeIds ?? []).length,
			armLine: !!run?.armWaxFill?.loopId
		};
	}
	// The teach aid: the p20 / wax tip of the stage fill.
	const teach: TeachAid | null = settings.robotId ? await teachAid(settings.robotId, stageTipProfile(protocol), calibration).catch((): TeachAid | null => null) : null;
	const robotName = (robots as any[]).find((r) => String(r._id) === settings.robotId)?.name ?? null;
	const protocolOptions: ProtocolOption[] = settings.robotId
		? await listStageProtocolOptions(settings.robotId, protocol).catch(() => [])
		: [];
	// Bridge-heartbeat health of the OT-2 the arm feeds (ready / busy / hung /
	// offline), the same read the Robots board makes; the page polls
	// /api/opentrons-lab/robots/health for the same shape afterwards.
	const health: RobotHealth | null = settings.robotId
		? ((await getRobotsHealth([{ _id: settings.robotId, name: robotName }]).catch(() => ({}) as Record<string, RobotHealth>))[settings.robotId] ?? null)
		: null;
	// The arm Pi's cable link to that robot (2026-11-06): usable or why not, and the path's ms.
	const link = settings.robotId ? await armLinkFor({ _id: settings.robotId, name: robotName ?? undefined }).catch(() => null) : null;
	return {
		settings,
		robotName,
		health,
		link,
		scannerDeviceId: scannerDeviceIdForRobot(robotName),
		robots: (robots as any[]).map((r) => ({ _id: String(r._id), name: r.name ?? String(r._id) })),
		moveSets: moveSets.filter((m) => !m.archived).map((m) => ({ _id: m._id, name: m.name, keyframes: m.keyframes.length })),
		sequences: sequences.filter((s) => !s.archived).map((s) => ({ _id: s._id, name: s.name, items: s.items.length })),
		calibration,
		protocol,
		protocolOptions,
		teach,
		activeLoop: active,
		recentLoops: (recent as any[]).map(loopView),
		readiness: readiness(settings, calibration, protocol, active, robotConflict?.message ?? null),
		blockingRun
	};
}

// ── the loop ─────────────────────────────────────────────────────────────

/**
 * Run tab: point the arm's OT-2 at its next fresh tip by hand (2026-11-19). The
 * rack is the stage fill's (p20). The next
 * loop's run starts exactly there (bims_tip_exact), then tracking carries on.
 */
export async function setNextTip(user: User, rawWell: unknown): Promise<{ well: string; robotName: string | null }> {
	await connectDB();
	const well = String(rawWell ?? '').trim().toUpperCase();
	const settings = await getSettings();
	if (!settings.robotId) throw new ArmWaxFillError('Setup: pick the OT-2 the arm feeds first.');
	if (await activeLoop()) throw new ArmWaxFillError('A loop is running. Set the next tip before the next loop.', 409);
	const protocol = await protocolFor(settings.robotId);
	const profile = stageTipProfile(protocol);
	let r: { well: string; index: number };
	try {
		r = await setManualNextTip(settings.robotId, profile, well, user.username ?? null);
	} catch (e) {
		throw new ArmWaxFillError(e instanceof Error ? e.message : String(e));
	}
	await audit(user, 'arm_wax_fill.next_tip', 'opentrons_robots', settings.robotId, { well: r.well, index: r.index, profile });
	const robot = await getRobot(settings.robotId);
	return { well: r.well, robotName: (robot as any)?.name ?? null };
}

/**
 * opts.tiprackRefilled (the Run card's New Tip Rack box, 2026-11-06): the
 * protocol's `tiprack_refilled` run-time parameter — the same box the legacy
 * wax-filling page has. The protocol then takes its tip from A1 and resets its
 * tracker file (/data/tip_tracker_<hostname>.json) on the robot; the wax run's
 * tip snapshot records the reset (run-lifecycle-records).
 */
export async function startLoop(
	user: User,
	rawRuns: unknown,
	opts: { startAt?: unknown; barcode?: unknown; tiprackRefilled?: unknown } = {}
): Promise<LoopView> {
	await connectDB();
	const tiprackRefilled = opts.tiprackRefilled === true || String(opts.tiprackRefilled ?? '') === 'true';
	const requestedRuns = Math.round(num(rawRuns, 'Number of runs'));
	const startAtRaw = String(opts.startAt ?? 'grab').trim() || 'grab';
	if (!(START_STEPS as readonly string[]).includes(startAtRaw)) throw new ArmWaxFillError(`Start at must be one of ${START_STEPS.join(', ')}.`);
	const startAt = startAtRaw as StartStep;
	const startBarcode = String(opts.barcode ?? '').trim();
	if (startAt === 'decide' && !startBarcode) throw new ArmWaxFillError('Enter the barcode of the cart on the stage to start at the fill.');
	if (requestedRuns < 1 || requestedRuns > 24) throw new ArmWaxFillError('Number of runs must be 1–24: one OT-2 run serves the whole loop and the protocol serves at most 24 carts.');
	const settings = await getSettings();
	const [calibration, protocol, active, robotConflict] = await Promise.all([
		getCalibration(settings.robotId),
		protocolFor(settings.robotId),
		activeLoop(),
		settings.robotId ? checkRobotConflict(settings.robotId) : Promise.resolve(null)
	]);
	if (startAt === 'decide' && !scanPresenceOnly(settings)) {
		// The same checks the scan applies, before the OT-2 run is created
		// (barcode-present-only checks nothing: a typed barcode is enough, like a read one).
		const problem = await cartScanProblem(startBarcode, settings.testMode);
		if (problem) throw new ArmWaxFillError(problem, 409);
	}
	const r = readiness(settings, calibration, protocol, active, robotConflict);
	if (r.blocking.length) throw new ArmWaxFillError(r.blocking.join(' '), 409);
	if (!protocol || !protocol.declaresCartLocation || !protocol.declaresLoop || !calibration?.cartLocation || !calibration.dispenseDepth || !calibration.scanPosition) {
		throw new ArmWaxFillError('The loop needs the one-run stage protocol on the robot and a taught cart location, dispense depth and scan position.', 409);
	}
	const robot = await getRobot(settings.robotId!);
	if (!robot) throw new ArmWaxFillError('The OT-2 is not registered or not active.', 409);
	const now = new Date();
	const _id = generateId();
	await ArmWaxFillRun.create({
		_id,
		robot: { _id: String(robot._id), name: robot.name ?? String(robot._id) },
		cartPosition: settings.cartPosition,
		requestedRuns,
		completedRuns: 0,
		skippedRuns: 0,
		status: 'running',
		grabAnimation: settings.grabAnimation,
		withdrawAnimation: settings.withdrawAnimation,
		failAnimation: settings.failAnimation,
		startStep: startAt,
		cycles: [{ index: 1, step: startAt, startedAt: now, ...(startAt === 'decide' ? { barcode: startBarcode } : {}) }],
		instructionSeq: 0,
		startedBy: opRef(user),
		startedAt: now
	});
	const loop = (await ArmWaxFillRun.findById(_id).lean()) as any;
	const abort = async (why: string) => {
		const at = new Date();
		await patchCycle(_id, 1, { step: 'failed', error: why, endedAt: at });
		await ArmWaxFillRun.updateOne({ _id }, { $set: { status: 'failed', error: why, endedAt: at, runFinished: true, ending: true } });
		await audit(user, 'arm_wax_fill.loop_failed', 'arm_wax_fill_runs', _id, { cycle: 1, step: 'start', error: why });
	};

	// 1. The start record on the robot BEFORE the run plays: the protocol reads it
	//    first thing and refuses to run without it (§5.1).
	try {
		await writeInstruction(user, loop, robot, 'start', 1, null);
	} catch (e) {
		const why = `Could not write the loop's start record on the robot: ${e instanceof Error ? e.message : String(e)}`;
		await abort(why);
		throw new ArmWaxFillError(why, 502);
	}

	// 2. ONE WaxFillingRun for the loop; carts join it as they are scanned and filled.
	const waxRunId = generateId();
	await WaxFillingRun.create({
		_id: waxRunId,
		robot: { _id: String(robot._id), name: robot.name ?? String(robot._id) },
		operator: opRef(user),
		status: 'Loading',
		waxSourceLot: settings.waxSourceLot ?? undefined,
		cartridgeIds: [],
		plannedCartridgeCount: requestedRuns,
		setupTimestamp: now,
		armWaxFill: { loopId: _id, oneRunPerLoop: true },
		notes: [
			{
				_id: generateId(),
				body: settings.scanPresenceOnly
					? `Robot-arm wax fill, BARCODE PRESENT ONLY (Setup): one run for loop ${_id} (${requestedRuns} cart${requestedRuns === 1 ? '' : 's'}) at the taught stage location; carts are only read at the scan — none is put on this run, drawn from its bucket or advanced, although wax is dispensed.`
					: `Robot-arm wax fill: one run for loop ${_id} (${requestedRuns} cart${requestedRuns === 1 ? '' : 's'}) at the taught stage location; one tip for the whole loop, parked in the wax between carts.`,
				phase: 'wax_run',
				author: opRef(user),
				createdAt: now
			}
		]
	});
	await ArmWaxFillRun.updateOne({ _id }, { $set: { waxRunId } });
	await audit(user, 'arm_wax_fill.wax_run_create', 'wax_filling_runs', waxRunId, { loopId: _id, requestedRuns });

	// 3. The ordinary start (freshness gate, create, play). The protocol homes,
	//    takes its one tip, probes it, aspirates and parks → `ARM PARKED 1`.
	const loopForm = loopRunForm(waxRunId, protocol, calibration, requestedRuns, settings, tiprackRefilled);
	await assertFormWithinSchema(String(robot._id), loopForm);
	const started = await startRunQueue('wax', loopForm, user);
	if (isActionFail(started)) {
		await revertUnstartedWaxRun(user, waxRunId, `start failed: ${started.fail.error}`).catch(() => null);
		await abort(`Wax fill did not start: ${started.fail.error}`);
		throw new ArmWaxFillError(`Wax fill did not start: ${started.fail.error}`, started.fail.status);
	}
	await ArmWaxFillRun.updateOne({ _id }, { $set: { opentronsRunId: started.opentronsRunId } });
	await patchCycle(_id, 1, { waxRunId, opentronsRunId: started.opentronsRunId });
	await audit(user, 'arm_wax_fill.loop_start', 'arm_wax_fill_runs', _id, {
		startAt,
		requestedRuns,
		tiprackRefilled,
		robotId: String(robot._id),
		cartPosition: settings.cartPosition,
		waxRunId,
		opentronsRunId: started.opentronsRunId,
		grab: settings.grabAnimation,
		withdraw: settings.withdrawAnimation,
		fail: settings.failAnimation
	});
	return (await getLoop(_id))!;
}

/** The running loop and its current (last) cycle, or a clear error. */
async function runningLoop(loopId: string): Promise<{ loop: any; cycle: any }> {
	await connectDB();
	const loop = (await ArmWaxFillRun.findById(loopId).lean()) as any;
	if (!loop) throw new ArmWaxFillError('Loop not found.', 404);
	if (loop.status !== 'running') throw new ArmWaxFillError(`This loop is ${loop.status}.`, 409);
	const cycle = loop.cycles?.[loop.cycles.length - 1];
	if (!cycle) throw new ArmWaxFillError('This loop has no cycle.', 409);
	return { loop, cycle };
}

function expectStep(cycle: any, ...steps: string[]) {
	if (!steps.includes(cycle.step)) throw new ArmWaxFillError(`Cycle ${cycle.index} is at "${cycle.step}", not ${steps.join(' / ')} — reload the page.`, 409);
}

async function patchCycle(loopId: string, index: number, set: Record<string, unknown>) {
	const $set: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(set)) $set[`cycles.$.${k}`] = v;
	await ArmWaxFillRun.updateOne({ _id: loopId, 'cycles.index': index }, { $set });
}

async function play(user: User, ref: AnimationRef | null, what: string): Promise<PlayResult> {
	if (!ref) throw new ArmWaxFillError(`No ${what} animation is set.`, 409);
	try {
		return ref.kind === 'sequence' ? await playSequence(user, ref.id) : await playMoveSet(user, ref.id);
	} catch (err) {
		if (err instanceof AnimateError) throw new ArmWaxFillError(`${what} animation: ${err.message}`, err.status);
		throw err;
	}
}

/**
 * Did the arm actually get where the animation ends? The Pi reports a replay
 * "finished" even when nothing moved (torque off, a wedged session — seen
 * 2026-10-30: a grab that never played, and the OT-2 was sent to scan an empty
 * stage). So every loop play is followed by a read of the arm against the
 * animation's last pose BEFORE the loop advances; a miss leaves the cycle
 * where it is (Resume plays the step again) and never moves the OT-2.
 */
async function assertArrived(user: User, loopId: string, cycle: any, ref: AnimationRef | null, what: string, armRunId: string | null): Promise<void> {
	if (!ref) return;
	let end: AnimationEnd;
	let check: ArrivalCheck;
	try {
		end = await animationEnd(ref);
		check = await checkArrival(end.target);
	} catch (err) {
		if (armRunId) logPlayArrivalLater(armRunId, 'loop_check');
		throw new ArmWaxFillError(
			`${ARRIVAL_MISS} the arm could not be checked after the ${what} (${err instanceof Error ? err.message : String(err)}). The OT-2 was NOT moved. Press Resume to play the ${what} again, or STOP RUN.`,
			502
		);
	}
	// The play's Arrival row (its 3 s trace) only now, after the loop's own read (2026-11-20).
	if (armRunId) logPlayArrivalLater(armRunId, 'loop_check');
	await audit(user, check.ok ? 'arm_wax_fill.arm_arrived' : 'arm_wax_fill.arm_not_arrived', 'arm_wax_fill_runs', loopId, {
		cycle: cycle.index,
		what,
		armRunId,
		pose: end.name,
		target: end.target,
		positions: check.positions,
		off: check.off,
		worst: check.worst,
		tol: check.tol
	});
	if (!check.ok) {
		await patchCycle(loopId, cycle.index, { arrivalMiss: true });
		throw new ArmWaxFillError(
			`${ARRIVAL_MISS} the arm did not reach the end of the ${what} ("${end.name}": servo ${check.worst!.servo} is ${check.worst!.steps} steps off, limit ${check.tol}). ` +
				`The OT-2 was NOT moved. Check the arm (torque; the Pi's run ${armRunId ?? ''} on the Control tab). Resume replays the ${what} only if the arm is back where that animation starts; ` +
				'otherwise use Return to home on the ARM CONNECTION card, press STOP RUN and start a new run.',
			409
		);
	}
	if (cycle.arrivalMiss) await patchCycle(loopId, cycle.index, { arrivalMiss: false });
}

/**
 * After an arrival miss the arm is somewhere the loop did not expect, and a
 * play's lead-in is a straight tween from wherever the arm is — through the
 * OT-2 or the tower, for all BIMS knows. So a replay is allowed only when the
 * arm is back at the animation's START pose; anything else means Return to
 * home and a new run (2026-11-04).
 */
async function assertReadyToReplay(user: User, loopId: string, cycle: any, ref: AnimationRef | null, what: string): Promise<void> {
	if (!cycle.arrivalMiss || !ref) return;
	let start: AnimationEnd;
	let check: ArrivalCheck;
	try {
		start = await animationStart(ref);
		check = await checkArrival(start.target);
	} catch (err) {
		throw new ArmWaxFillError(
			`The arm could not be read before replaying the ${what} (${err instanceof Error ? err.message : String(err)}). Use Return to home on the ARM CONNECTION card, press STOP RUN and start a new run.`,
			502
		);
	}
	await audit(user, 'arm_wax_fill.replay_check', 'arm_wax_fill_runs', loopId, { cycle: cycle.index, what, pose: start.name, target: start.target, positions: check.positions, off: check.off, worst: check.worst, tol: check.tol, ok: check.ok });
	if (!check.ok) {
		throw new ArmWaxFillError(
			`The ${what} is not replayed: after the earlier miss the arm is not where "${start.name}" starts (servo ${check.worst!.servo} is ${check.worst!.steps} steps off, limit ${check.tol}). ` +
				'Use Return to home on the ARM CONNECTION card, press STOP RUN and start a new run.',
			409
		);
	}
}

// ── The OT-2 run is the gate: the arm moves only while the run is PARKED ──
//
// ARM-WAX-LOOP-B (docs/prds/ARM-WAX-LOOP-B-ONE-RUN-PER-LOOP.md §5): ONE OT-2
// run serves the whole loop. The protocol parks its tip in the wax tube and
// pauses `ARM PARKED <i>` whenever the arm may move (grab, withdraw, the fail
// animation — the tube is neither the calibrator nor the stage); it pauses
// `ARM AT_SCAN <i>` with the gantry over the stage, where the arm must not.
// BIMS steers it with the instruction file the bridge daemon writes on the
// robot (/data/arm_loop.json: scan / fill / skip / end) and resumes it; the
// arm plays only after the robot itself reports the PARKED pause for the
// expected cart (assertRunParked) — the stamp the gantry home used to be.

/** Seconds after which an arm-line gantry home no longer counts as fresh for the scanner sweep (legacy per-cart line). */
export const GANTRY_HOME_FRESH_S = 120;

/**
 * Legacy per-cart line, kept for /api/scanner/sweep: seconds since this line
 * homed the gantry for the loop's current cycle. The one-run loop never
 * stamps gantryHomedForGrabAt (the scan is the protocol's own move and the
 * daemon reads the scanner over serial), so this is null for it.
 */
export async function armLineGantryHomedAgoS(loopId: string, robotId: string): Promise<number | null> {
	await connectDB();
	const loop = (await ArmWaxFillRun.findById(loopId).lean()) as any;
	if (!loop || loop.status !== 'running' || String(loop.robot?._id ?? '') !== robotId) return null;
	const cycle = loop.cycles?.[loop.cycles.length - 1];
	const at = cycle?.step === 'scan' ? cycle.gantryHomedForGrabAt : null;
	if (!(at instanceof Date)) return null;
	const ago = (Date.now() - at.getTime()) / 1000;
	return ago >= 0 && ago < GANTRY_HOME_FRESH_S ? Math.round(ago) : null;
}

const waitMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const BRIDGE_POLL_MS = 250;
type BridgeKind = 'read_scanner' | 'write_file' | 'scan_at_pause';
/** How long the daemon's scan_at_pause waits for the run to reach `ARM AT_SCAN <i>` (the lift + the move take ~5 s). */
const SCAN_PAUSE_TIMEOUT_S = 90;
/** The scanner's read window per attempt (one retry follows): a cart that is there decodes on the first burst. */
const SCAN_READ_WINDOW_S = 5;

/** The daemon answered a command with failed / expired. */
class BridgeCommandFailed extends ArmWaxFillError {
	constructor(kind: BridgeKind, status: string, error: string | null) {
		super(`The robot's bridge ${status} the ${kind} command${error ? `: ${error}` : ''}.`, 502);
	}
}

/** Enqueue a queue-line command for the robot's bridge daemon; returns its id. */
async function enqueueBridgeCommand(robot: any, user: User, kind: BridgeKind, payload: Record<string, unknown>, ttlMs: number): Promise<string> {
	const cmd = await Ot2BridgeCommand.create({
		_id: generateId(),
		robotId: String(robot._id),
		deviceId: bridgeDeviceIdForRobot(robot),
		kind,
		payload,
		ttlMs,
		requestedBy: user.username
	});
	return String(cmd._id);
}

/** Wait up to `waitMs` for a queued command's result body; `done: false` when it is still pending. Throws BridgeCommandFailed. */
async function pollBridgeCommand(id: string, kind: BridgeKind, waitMs: number): Promise<{ done: true; body: any } | { done: false }> {
	const deadline = Date.now() + waitMs;
	for (;;) {
		const doc = (await Ot2BridgeCommand.findById(id).select('status result error createdAt ttlMs').lean()) as any;
		if (!doc) throw new BridgeCommandFailed(kind, 'expired', 'the command record is gone');
		if (doc.status === 'completed') return { done: true, body: doc.result?.body ?? {} };
		if (doc.status === 'failed' || doc.status === 'expired') throw new BridgeCommandFailed(kind, doc.status, doc.error ?? null);
		// Nobody else reaps a command the daemon never claimed, or claimed and never
		// answered (the daemon's own poll is the only reaper, and a daemon that is
		// gone does not poll): past its TTL it is dead, not pending (2026-11-04).
		const ageMs = doc.createdAt ? Date.now() - new Date(doc.createdAt).getTime() : 0;
		const ttlMs = Number(doc.ttlMs);
		if ((doc.status === 'pending' || doc.status === 'claimed') && Number.isFinite(ttlMs) && ttlMs > 0 && ageMs > ttlMs) {
			const why = `no answer from the bridge daemon within ${Math.round(ttlMs / 1000)} s (command ${doc.status})`;
			await Ot2BridgeCommand.updateOne({ _id: id, status: { $in: ['pending', 'claimed'] } }, { $set: { status: 'expired', error: why, completedAt: new Date() } }).catch(() => {});
			throw new BridgeCommandFailed(kind, 'expired', why);
		}
		if (Date.now() >= deadline) return { done: false };
		await waitMs_(BRIDGE_POLL_MS);
	}
}
const waitMs_ = waitMs;

/**
 * Enqueue a queue-line command for the robot's bridge daemon and wait for its
 * result body (the way /api/scanner/calibrate-tip does). `read_scanner` and
 * `write_file` touch no motion: the daemon's serial scanner and its filesystem.
 */
async function bridgeCommand(robot: any, user: User, kind: BridgeKind, payload: Record<string, unknown>, timeoutMs: number): Promise<any> {
	const id = await enqueueBridgeCommand(robot, user, kind, payload, timeoutMs + 30_000);
	const r = await pollBridgeCommand(id, kind, timeoutMs);
	if (r.done) return r.body;
	await Ot2BridgeCommand.updateOne(
		{ _id: id, status: { $in: ['pending', 'claimed'] } },
		{ $set: { status: 'expired', error: 'BIMS gave up waiting for the bridge daemon', completedAt: new Date() } }
	).catch(() => {});
	throw new ArmWaxFillError(`The robot's bridge did not answer the ${kind} command within ${Math.round(timeoutMs / 1000)} s — is the bridge daemon online (and does it know ${kind})?`, 504);
}

/**
 * Write the next instruction (§5.1) for the protocol: seq 0 for the start
 * record, else the loop's seq + 1. The record is remembered on the loop as
 * pendingInstruction so a run resumed from outside can be given it again.
 */
async function writeInstruction(user: User, loop: any, robot: any, action: ArmLoopAction, cart: number, barcode: string | null): Promise<number> {
	const seq = action === 'start' ? 0 : Number(loop.instructionSeq ?? 0) + 1;
	const instruction: ArmLoopInstruction = { seq, loop: String(loop._id), cart, action, barcode };
	await ArmWaxFillRun.updateOne({ _id: loop._id }, { $set: { instructionSeq: seq, pendingInstruction: instruction } });
	loop.instructionSeq = seq;
	loop.pendingInstruction = instruction;
	// 2026-11-06, the cable: the arm Pi holds the instruction and the protocol
	// long-polls it over the cable (/ot2/loop/instruction), so it acts the moment
	// the run resumes. The FILE is still written — for the start record always
	// (the protocol reads its start there, and learns the Pi's URLs from it), and
	// otherwise as a mirror the protocol falls back to when it cannot reach the
	// Pi: queued without waiting when the Pi took it, awaited when it did not.
	// The file itself goes over the cable too (later 2026-11-06): the arm Pi writes
	// it on the robot over SSH (~0.3 s); the queue's write_file is the fallback.
	let via: 'arm-pi' | 'file' = 'file';
	let fileVia: 'cable' | 'queue' = 'cable';
	const writeFile = async (json: Record<string, unknown>, wait: boolean) => {
		if (await armWriteFile(robot, json)) return;
		fileVia = 'queue';
		if (wait) await bridgeCommand(robot, user, 'write_file', { path: ARM_LOOP_INSTRUCTION_PATH, json }, 60_000);
		else await enqueueBridgeCommand(robot, user, 'write_file', { path: ARM_LOOP_INSTRUCTION_PATH, json }, 90_000).catch(() => null);
	};
	if (action === 'start') {
		const link = await armLinkFor(robot);
		const arm_pi_urls = armPiUrls(link.status);
		await writeFile({ ...instruction, arm_pi_urls }, true);
		if (await armSetInstruction(robot, instruction)) via = 'arm-pi';
	} else if (await armSetInstruction(robot, { ...instruction, run_id: loop.opentronsRunId ?? null })) {
		via = 'arm-pi';
		await writeFile({ ...instruction }, false);
	} else {
		await writeFile({ ...instruction }, true);
	}
	await audit(user, 'arm_wax_fill.instruction', 'arm_wax_fill_runs', String(loop._id), { seq, action, cart, barcode, via, fileVia });
	return seq;
}

interface RunPauseRead {
	/** The OT-2 run's status (idle / running / paused / succeeded / failed / stopped …). */
	status: string;
	/** The pause's message when the run is paused at a waitForResume, else null. */
	message: string | null;
	/** The message parsed as one of this line's pauses, else null. */
	pause: ArmPause | null;
	/** The last ARM pause or announcement in the run's command log (see armMayMove), else null. */
	last: ArmMarker | null;
	/** The ARM marker before `last`, else null. */
	prev: ArmMarker | null;
}

/**
 * The run's status and, when paused, the waitForResume it is paused at
 * (GET /runs/{id}, then the commands page centred on the current command —
 * the tail of the run when that page falls short).
 */
async function readRunPause(robot: any, runId: string): Promise<RunPauseRead> {
	const read = async (path: string): Promise<any> => {
		const r = await ot2Get(robot, path);
		if (!r.ok) throw new Error(`GET ${path} → HTTP ${r.status}`);
		return r.json();
	};
	let run: any;
	try {
		run = (await read(`/runs/${runId}`))?.data;
	} catch (e) {
		throw new ArmWaxFillError(`The OT-2 run could not be read (${e instanceof Error ? e.message : String(e)}).`, 502);
	}
	let status = String(run?.status ?? 'unknown');
	if (status !== 'paused' && status !== 'running') return { status, message: null, pause: null, last: null, prev: null };
	// The tail of the command log: the current pause (if any) and the last ARM
	// announcement. Without a cursor the robot centres the page on the current
	// command; re-read from the end when that page does not reach the end.
	const PAGE = 50;
	let cmds: any[] = [];
	try {
		let page = await read(`/runs/${runId}/commands?pageLength=${PAGE}`);
		cmds = Array.isArray(page?.data) ? page.data : [];
		const total = Number(page?.meta?.totalLength ?? 0);
		const end = Number(page?.meta?.cursor ?? 0) + cmds.length;
		if (total > 0 && end < total) {
			page = await read(`/runs/${runId}/commands?cursor=${Math.max(0, total - PAGE)}&pageLength=${PAGE}`);
			cmds = Array.isArray(page?.data) ? page.data : [];
		}
	} catch {
		cmds = [];
	}
	// Status first, log second: a pause beginning between the two reads looks like a
	// running run on a waitForResume (tornPauseRead). Read the status until they agree.
	for (let i = 0; i < 3 && tornPauseRead(status, cmds); i++) {
		if (i) await waitMs(150);
		try {
			status = String((await read(`/runs/${runId}`))?.data?.status ?? status);
		} catch {
			break;
		}
	}
	if (status !== 'paused' && status !== 'running') return { status, message: null, pause: null, last: null, prev: null };
	const waits = cmds.filter((c) => c?.commandType === 'waitForResume');
	const cur = status === 'paused' ? (waits.find((c) => c.status === 'running') ?? waits[waits.length - 1] ?? null) : null;
	const message = cur?.params?.message ? String(cur.params.message) : null;
	let last: ArmMarker | null = null;
	let prev: ArmMarker | null = null;
	for (const c of cmds) {
		let m: ArmMarker | null = null;
		if (c?.commandType === 'waitForResume') {
			const p = parseArmPause(c?.params?.message);
			if (p) m = { kind: p.kind, cart: p.cart, paused: c.status === 'running' };
		} else if (c?.commandType === 'comment') {
			const a = parseArmComment(c?.params?.message);
			if (a) m = { kind: a.kind, cart: a.cart, paused: false };
		}
		if (m) {
			prev = last;
			last = m;
		}
	}
	return { status, message, pause: parseArmPause(message), last, prev };
}

/**
 * The arm may move: parked for `want.parked`, or — the overlap Alejandro asked
 * for — the run still RUNNING right after 'ARM CALIBRATED' (start-up: it now
 * only aspirates and parks) or after 'ARM CLEAR <i>' (it has left the stage
 * for the tube: re-aspirate and park, or trash the tip and home). Anything
 * else — a resumed pause on its way to the scan or the holes, the calibrator,
 * an ended run — refuses.
 */
async function assertArmMayMove(robot: any, loop: any, want: ArmMoveWant, what: string, ctx: { uninstructed?: boolean } = {}): Promise<RunPauseRead> {
	if (!loop.opentronsRunId) throw new ArmWaxFillError(`This loop has no robot run — the arm will not ${what}.`, 409);
	const r = await readRunPause(robot, String(loop.opentronsRunId));
	if (armMayMove(r.status, r.last, want, { prev: r.prev, uninstructed: ctx.uninstructed })) return r;
	const where =
		r.status !== 'paused' && r.status !== 'running'
			? `is ${r.status}`
			: r.status === 'paused'
				? r.message
					? `is paused at "${r.message}"`
					: 'is paused without an ARM note'
				: r.last
					? `is running after "ARM ${r.last.kind}${r.last.cart ? ` ${r.last.cart}` : ''}"`
					: 'is running with no ARM announcement yet';
	throw new ArmWaxFillError(`The OT-2 run ${where} — not clear of the calibrator and the stage for cart ${want.parked - (want.orClear != null ? 1 : 0)}; the arm will not ${what}.`, 409);
}

/** Resume the run (the OT-2's action for it is 'play'; it has no 'resume'). */
async function resumeRun(robot: any, runId: string): Promise<void> {
	// Already running (a park resumed from outside the loop: the protocol is
	// polling the instruction file where it stands) — the file write is enough;
	// 'play' on a running run is refused by the robot.
	try {
		const g = await ot2Get(robot, `/runs/${runId}`);
		if (g.ok && String(((await g.json()) as any)?.data?.status ?? '') === 'running') return;
	} catch {
		/* fall through to the play */
	}
	let res: Response;
	try {
		res = await ot2Post(robot, `/runs/${runId}/actions`, { data: { actionType: 'play' } });
	} catch (e) {
		throw new ArmWaxFillError(`The OT-2 could not be resumed (${e instanceof Error ? e.message : String(e)}).`, 502);
	}
	if (!res.ok) {
		const body: any = await res.json().catch(() => ({}));
		throw new ArmWaxFillError(`The OT-2 refused to resume its run (${body?.message ?? body?.errors?.[0]?.detail ?? `HTTP ${res.status}`}).`, 502);
	}
}

/**
 * What the grab of `cart` needs: parked for it, or running after CALIBRATED
 * (cart 1: the probe succeeded, so a tip is on — never PROBING, 2026-11-06) /
 * after CLEAR of the previous cart.
 */
function grabWant(cart: number): ArmMoveWant {
	return cart === 1 ? { parked: 1, orCalibrated: true } : { parked: cart, orClear: cart - 1 };
}

/** What the fail animation of `cart` needs: parked for the next cart, or running after CLEAR of this one. */
function afterCartWant(cart: number): ArmMoveWant {
	return { parked: cart + 1, orClear: cart };
}

/**
 * What the withdraw of `cart` needs: the same, or — Alejandro, 2026-11-05 —
 * the run still RUNNING right after 'ARM FILLED <cart>': its final row filled,
 * the tip out of the last hole, the gantry on its way off the stage to the tube.
 */
function withdrawWant(cart: number): ArmMoveWant {
	return { parked: cart + 1, orClear: cart, orFilled: cart };
}

/** The arm moves only while the run is paused at `ARM PARKED <cart>`: the tip in the wax tube, nothing over the stage. */
async function assertRunParked(robot: any, loop: any, cart: number, what: string): Promise<RunPauseRead> {
	if (!loop.opentronsRunId) throw new ArmWaxFillError(`This loop has no robot run — the arm will not ${what}.`, 409);
	const r = await readRunPause(robot, String(loop.opentronsRunId));
	if (isParkedFor(r.pause, cart)) return r;
	const where = r.status !== 'paused' ? `is ${r.status}` : r.message ? `is paused at "${r.message}"` : 'is paused without an ARM note';
	throw new ArmWaxFillError(`The OT-2 run ${where}, not parked in the wax tube for cart ${cart} — the arm will not ${what}.`, 409);
}

type AwaitResult = { done: true; read: RunPauseRead } | { done: false; terminal: string | null; read: RunPauseRead };

const AWAIT_POLL_MS = 750;
/** One page action's wait budget (the action's maxDuration is 120 s). */
const AWAIT_BUDGET_MS = 85_000;
const waitBudgetStore = new AsyncLocalStorage<number>();
/**
 * Run `fn` with a shorter wait budget per call (the arm Pi's steps, 2026-11-20): an
 * answer held for ~85 s was lost on the Pi's Wi-Fi (BIMS answered at 86 s, the Pi
 * timed out at 130 s, 2026-11-19), so the Pi's waits now come back sooner and it asks again.
 */
export const withWaitBudget = <T>(ms: number, fn: () => Promise<T>): Promise<T> => waitBudgetStore.run(ms, fn);
const waitBudgetMs = (): number => waitBudgetStore.getStore() ?? AWAIT_BUDGET_MS;

/**
 * Wait for the run to pause at `expect`. Returns done:false with `terminal`
 * set when the run ended instead, or with terminal null when the budget ran
 * out (the page calls again). A `NO_INSTRUCTION` pause means the run was
 * resumed from outside the loop and found nothing new: the outstanding
 * instruction for that cart is written again and the run resumed; with none
 * outstanding nothing is safe to send and the wait fails.
 */
async function awaitPause(
	user: User,
	loop: any,
	robot: any,
	expect: ArmPause & { orClear?: number; orFilled?: number; orCalibrated?: boolean; uninstructed?: boolean; anyLoopStatus?: boolean },
	maxWaitMs = waitBudgetMs()
): Promise<AwaitResult> {
	const runId = String(loop.opentronsRunId ?? '');
	if (!runId) throw new ArmWaxFillError('This loop has no robot run.', 409);
	const deadline = Date.now() + maxWaitMs;
	// Over the cable (2026-11-06) the Pi polls the run every 150 ms and answers
	// the moment the read changes (fingerprint `fp`), so one HTTPS call replaces
	// up to ~25 queue polls; the queue polling below is the fallback.
	let fp: string | null = null;
	for (;;) {
		let r: RunPauseRead;
		let viaPi = false;
		const w = await ot2WaitChange(robot, runId, fp, Math.min(20, Math.max(1, Math.floor((deadline - Date.now()) / 1000))));
		if (w) {
			r = { status: w.status, message: w.message, pause: w.pause as ArmPause | null, last: w.last as ArmMarker | null, prev: w.prev as ArmMarker | null };
			fp = w.fp;
			viaPi = true;
		} else {
			r = await readRunPause(robot, runId);
			fp = null;
		}
		// STOP RUN (or Reset) ended the loop while this wait held a step: answer now, so the
		// arm Pi's driver is free for the next loop (2026-11-19: it stayed held ~90 s and refused it).
		if (!expect.anyLoopStatus && !(await ArmWaxFillRun.exists({ _id: loop._id, status: 'running' }))) {
			throw new ArmWaxFillError('The loop is no longer running.', 409);
		}
		if (OT2_RUN_TERMINAL.has(r.status)) return { done: false, terminal: r.status, read: r };
		if (r.pause && r.pause.kind === expect.kind && r.pause.cart === expect.cart) return { done: true, read: r };
		// The announcements, and a park resumed from outside the loop that never moved.
		if (expect.kind === 'PARKED' && armMayMove(r.status, r.last, { parked: expect.cart, orClear: expect.orClear, orFilled: expect.orFilled, orCalibrated: expect.orCalibrated }, { prev: r.prev, uninstructed: expect.uninstructed })) {
			return { done: true, read: r };
		}
		if (expect.kind === 'AT_SCAN' && atScanFor(r.status, r.last, r.prev, expect.cart)) return { done: true, read: r };
		if (r.pause?.kind === 'NO_INSTRUCTION') {
			const p = loop.pendingInstruction;
			if (p && p.action !== 'start' && Number(p.cart) === r.pause.cart) {
				await writeInstruction(user, loop, robot, p.action as ArmLoopAction, Number(p.cart), p.barcode ?? null);
				await audit(user, 'arm_wax_fill.instruction_rewritten', 'arm_wax_fill_runs', String(loop._id), { cart: p.cart, action: p.action, pause: r.message });
				await resumeRun(robot, runId);
			} else {
				throw new ArmWaxFillError(
					`The OT-2 run was resumed from outside this loop and is waiting for an instruction ("${r.message}") BIMS has not issued. Press STOP RUN and start the loop again.`,
					409
				);
			}
		}
		if (Date.now() >= deadline) {
			await audit(user, 'arm_wax_fill.await_timeout', 'arm_wax_fill_runs', String(loop._id), { expect, status: r.status, message: r.message, last: r.last, prev: r.prev });
			return { done: false, terminal: null, read: r };
		}
		if (!viaPi) await waitMs(AWAIT_POLL_MS);
	}
}

/**
 * The robot run ended while a cycle was mid-way (a protocol error, a stop from
 * the Opentrons app, a cancel on the Robots page): record the end on the wax
 * run exactly as a per-cart fill's end was recorded, cancel it when it did not
 * succeed (the robot log decides which carts were finished), and fail the loop.
 */
async function runEndedMidLoop(user: User, loop: any, cycle: any, step: string, status: string): Promise<LoopView> {
	let note = '';
	// The robot's own reason (GET /runs/{id} → data.errors[].detail) — the first
	// loop on the robot failed at the scan move and the page said only "ended failed".
	let detail = '';
	if (loop.opentronsRunId) {
		try {
			const robot = await loopRobot(loop);
			const r = await ot2Get(robot, `/runs/${loop.opentronsRunId}`);
			if (r.ok) {
				const errs = (((await r.json()) as any)?.data?.errors ?? []) as any[];
				const why = errs
					.map((e) => String(e?.detail ?? e?.errorType ?? '').trim())
					.filter(Boolean)
					.slice(0, 2)
					.join(' | ');
				if (why) detail = ` Robot: ${why}`;
			}
		} catch {
			/* best effort */
		}
	}
	if (loop.waxRunId) {
		const fin = await recordRunFinishedQueue('wax', String(loop.waxRunId), status, user).catch((e) => ({ fail: { status: 500, error: (e as Error).message } }));
		if (isActionFail(fin)) note += ` The wax run's end could not be recorded (${fin.fail.error}).`;
		if (status !== 'succeeded') {
			const stop = await stopRunQueue('wax', 'cancel', String(loop.waxRunId), { reason: `Robot-arm wax fill: robot run ended ${status} during cycle ${cycle.index}` }, user).catch((e) => ({
				fail: { status: 500, error: (e as Error).message }
			}));
			if (isActionFail(stop)) note += ` The wax run could not be cancelled automatically (${stop.fail.error}) — cancel it on the Robots page.`;
		}
	}
	await ArmWaxFillRun.updateOne({ _id: loop._id }, { $set: { runFinished: true, ending: true, opentronsRunFinalStatus: status } });
	return failLoop(user, String(loop._id), step, `The robot run ended ${status} before the cycle finished.${detail}${note}`, { opentronsRunFinalStatus: status, robotError: detail || null });
}

/** Send `end` and resume: the protocol lifts, trashes the tip and homes. Best effort — the note says when it could not. */
async function sendEnd(user: User, loop: any, robot: any, cart: number): Promise<string | null> {
	if (loop.ending || !loop.opentronsRunId) return null;
	try {
		// The resume that carries `end` needs the run paused at the park; after a
		// CLEAR the park is seconds away.
		const w = await awaitPause(user, loop, robot, { kind: 'PARKED', cart: cart + 1, uninstructed: true, anyLoopStatus: true }, 60_000);
		if (!w.done) throw new Error(w.terminal ? `the robot run ended ${w.terminal}` : 'the run did not park within 60 s');
		await writeInstruction(user, loop, robot, 'end', cart, null);
		await resumeRun(robot, String(loop.opentronsRunId));
		await ArmWaxFillRun.updateOne({ _id: loop._id }, { $set: { ending: true } });
		loop.ending = true;
		await audit(user, 'arm_wax_fill.loop_end_sent', 'arm_wax_fill_runs', String(loop._id), { cart });
		return null;
	} catch (e) {
		const why = e instanceof Error ? e.message : String(e);
		await audit(user, 'arm_wax_fill.loop_end_failed', 'arm_wax_fill_runs', String(loop._id), { cart, error: why });
		return `The end instruction could not be sent (${why}) — the robot run is still parked; press STOP RUN or cancel it on the Robots page.`;
	}
}

/** The loop's robot, or a clear refusal. */
async function loopRobot(loop: any): Promise<any> {
	const robot = await getRobot(String(loop.robot?._id ?? ''));
	if (!robot) throw new ArmWaxFillError('The OT-2 is not registered or not active — the loop cannot go on.', 409);
	return robot;
}

/**
 * Before the grab: wait until the run is parked for this cart — `ARM PARKED 1`
 * after the loop start's home, tip, probe and first aspirate (~70 s), or at
 * once on later carts (the protocol parked before the previous withdraw).
 * Bounded per call; the page calls again while `done` is false.
 */
export async function cycleAwaitParked(user: User, loopId: string): Promise<{ done: boolean; loop: LoopView }> {
	const { loop, cycle } = await runningLoop(loopId);
	// Before the grab (cycles after the first) or before the scan (every cycle:
	// on cycle 1 the grab overlapped the OT-2's start-up, so the run may still
	// be homing / taking its tip / parking when the scan is due).
	// A loop started at the fill or the withdraw also waits for PARKED 1 before its first instruction.
	if (!['grab', 'scan', 'decide', 'withdraw'].includes(String(cycle.step))) expectStep(cycle, 'grab', 'scan', 'decide', 'withdraw');
	const robot = await loopRobot(loop);
	const want: ArmMoveWant = cycle.step === 'grab' ? grabWant(cycle.index) : { parked: cycle.index };
	const r = await awaitPause(user, loop, robot, { kind: 'PARKED', cart: cycle.index, orClear: want.orClear, orCalibrated: want.orCalibrated, uninstructed: !cycle.scanSeq });
	if (!r.done && r.terminal) return { done: true, loop: await runEndedMidLoop(user, loop, cycle, String(cycle.step), r.terminal) };
	if (r.done) await audit(user, 'arm_wax_fill.run_parked', 'arm_wax_fill_runs', loopId, { cycle: cycle.index, before: cycle.step, message: r.read.message });
	return { done: r.done, loop: (await getLoop(loopId))! };
}

/** Step 1: the arm MOVES through the grab animation — only while the run is parked for this cart. */
export async function cycleGrab(user: User, loopId: string): Promise<{ play: PlayResult; cycle: number }> {
	const { loop, cycle } = await runningLoop(loopId);
	expectStep(cycle, 'grab');
	if (loop.stopRequested) throw new ArmWaxFillError('Stop was requested — the loop ends here.', 409);
	const robot = await loopRobot(loop);
	await assertArmMayMove(robot, loop, grabWant(cycle.index), 'grab', { uninstructed: !cycle.scanSeq });
	await assertReadyToReplay(user, loopId, cycle, animRef(loop.grabAnimation), 'grab');
	const playedAt = new Date();
	const p = await play(user, animRef(loop.grabAnimation), 'grab');
	await patchCycle(loopId, cycle.index, { grabArmRunId: p.runId, startedAt: cycle.startedAt ?? new Date(), grabPlayedAt: playedAt, grabPlannedS: p.durationS });
	await audit(user, 'arm_wax_fill.cycle_grab', 'arm_wax_fill_runs', loopId, { cycle: cycle.index, armRunId: p.runId, durationS: p.durationS });
	return { play: p, cycle: cycle.index };
}

/** The grab play ended (and was settled): on to the scan. */
export async function cycleGrabDone(user: User, loopId: string): Promise<LoopView> {
	const { loop, cycle } = await runningLoop(loopId);
	expectStep(cycle, 'grab');
	await assertArrived(user, loopId, cycle, animRef(loop.grabAnimation), 'grab', cycle.grabArmRunId ?? null);
	await recordArmLoopStep({ step: 'grab', loopId, cart: cycle.index, startedAt: cycle.grabPlayedAt, plannedS: cycle.grabPlannedS, animation: loop.grabAnimation?.name ?? null, user });
	await patchCycle(loopId, cycle.index, { step: 'scan' });
	return (await getLoop(loopId))!;
}

/**
 * Step 2a: tell the protocol to go to the scan position. Only from PARKED —
 * the arm has just finished its grab and settled — and only once per cycle.
 */
export async function cycleScanStart(user: User, loopId: string): Promise<LoopView> {
	const { loop, cycle } = await runningLoop(loopId);
	expectStep(cycle, 'scan');
	if (cycle.scanSeq) return (await getLoop(loopId))!; // a retry after a reload
	const robot = await loopRobot(loop);
	await assertArmMayMove(robot, loop, { parked: cycle.index }, 'send the scan instruction', { uninstructed: true });
	const seq = await writeInstruction(user, loop, robot, 'scan', cycle.index, null);
	// The barcode over the cable (2026-11-06): with the robot's daemon saying hello to
	// the arm Pi (1.7.0, ARM_PI_URLS), the Pi asks it to scan the moment the run
	// reaches AT_SCAN and cycleScanRead long-polls the Pi for the barcode — no queue
	// command at all. Otherwise the queue's scan_at_pause below, as before.
	if (armScanAvailable(await armLinkFor(robot))) {
		await resumeRun(robot, String(loop.opentronsRunId));
		await patchCycle(loopId, cycle.index, { scanSeq: seq, scanCommandId: null, scanVia: 'arm-pi' });
		await audit(user, 'arm_wax_fill.cycle_scan_sent', 'arm_wax_fill_runs', loopId, { cycle: cycle.index, seq, scanVia: 'arm-pi' });
		return (await getLoop(loopId))!;
	}
	// The daemon watches the run LOCALLY for `ARM AT_SCAN <i>` and reads the scanner
	// the moment it lands (one queue command, answered from its own thread), so
	// cycleScanRead only waits for that answer — no relayed polling of the run and
	// no second command. A daemon that predates scan_at_pause fails the command
	// ("unknown command kind") and cycleScanRead falls back to polling the run.
	// Queued ALONGSIDE the resume (2026-11-05): the watcher waits for AT_SCAN and
	// waits out a run still parked, so the resume's round trip no longer precedes it.
	const [, scanCommandId] = await Promise.all([
		resumeRun(robot, String(loop.opentronsRunId)),
		enqueueBridgeCommand(
			robot,
			user,
			'scan_at_pause',
			{ runId: String(loop.opentronsRunId), cart: cycle.index, pauseTimeoutS: SCAN_PAUSE_TIMEOUT_S, scanTimeoutS: SCAN_READ_WINDOW_S },
			SCAN_PAUSE_TIMEOUT_S * 1000 + 60_000
		).catch(async (e): Promise<string | null> => {
			await audit(user, 'arm_wax_fill.scan_command_not_queued', 'arm_wax_fill_runs', loopId, { cycle: cycle.index, error: e instanceof Error ? e.message : String(e) });
			return null;
		})
	]);
	await patchCycle(loopId, cycle.index, { scanSeq: seq, scanCommandId });
	await audit(user, 'arm_wax_fill.cycle_scan_sent', 'arm_wax_fill_runs', loopId, { cycle: cycle.index, seq, scanCommandId });
	return (await getLoop(loopId))!;
}

/**
 * Step 2b: once the run reports `ARM AT_SCAN <i>` (gantry over the stage, arm
 * still), the daemon reads the scanner over serial — no maintenance run, no
 * motion. Nothing read, or a cart that cannot be filled → the fail route.
 * Bounded; `pending` while the run has not reached the scan position yet.
 */
export async function cycleScanRead(user: User, loopId: string): Promise<{ pending: boolean; loop: LoopView }> {
	const { loop, cycle } = await runningLoop(loopId);
	expectStep(cycle, 'scan');
	if (!cycle.scanSeq) throw new ArmWaxFillError('The scan instruction has not been sent yet.', 409);
	const robot = await loopRobot(loop);
	let barcode = '';
	let raw = '';
	let viaDaemon = false;
	if (cycle.scanVia === 'arm-pi') {
		const runId = String(loop.opentronsRunId);
		const deadline = Date.now() + waitBudgetMs();
		let w: Awaited<ReturnType<typeof armScanWait>> = null;
		for (;;) {
			w = await armScanWait(robot, runId, cycle.index, Math.min(20, Math.max(1, (deadline - Date.now()) / 1000)));
			if (!w || w.result || (w.run_status && OT2_RUN_TERMINAL.has(w.run_status)) || Date.now() >= deadline) break;
		}
		if (!w) {
			// The Pi could not be asked: hand the scan to the queue (the daemon watches for the pause itself).
			const scanCommandId = await enqueueBridgeCommand(
				robot,
				user,
				'scan_at_pause',
				{ runId, cart: cycle.index, pauseTimeoutS: SCAN_PAUSE_TIMEOUT_S, scanTimeoutS: SCAN_READ_WINDOW_S },
				SCAN_PAUSE_TIMEOUT_S * 1000 + 60_000
			).catch(() => null);
			await patchCycle(loopId, cycle.index, { scanVia: 'queue', scanCommandId });
			await audit(user, 'arm_wax_fill.scan_fallback_queue', 'arm_wax_fill_runs', loopId, { cycle: cycle.index, scanCommandId });
			return { pending: true, loop: (await getLoop(loopId))! };
		}
		if (w.run_status && OT2_RUN_TERMINAL.has(w.run_status) && !w.result) return { pending: false, loop: await runEndedMidLoop(user, loop, cycle, 'scan', w.run_status) };
		if (!w.result) return { pending: true, loop: (await getLoop(loopId))! };
		viaDaemon = true;
		await audit(user, 'arm_wax_fill.scan_over_cable', 'arm_wax_fill_runs', loopId, { cycle: cycle.index, waitedMs: w.waited_ms, scanMs: w.result.scan_ms ?? null, attempts: w.result.attempts ?? null, error: w.result.error ?? null, pause: w.result.pause ?? null });
		barcode = String(w.result.barcode ?? '').trim();
		raw = String(w.result.raw ?? '');
	} else if (cycle.scanCommandId) {
		// The daemon's scan_at_pause reads the scanner the moment the run pauses at the scan position; wait for its answer.
		let answer: { done: true; body: any } | { done: false } | null = null;
		try {
			answer = await pollBridgeCommand(String(cycle.scanCommandId), 'scan_at_pause', waitBudgetMs());
		} catch (e) {
			if (e instanceof BridgeCommandFailed && /unknown command kind/i.test(e.message)) {
				// The daemon predates scan_at_pause (1.5.0): poll the run from here instead.
				await audit(user, 'arm_wax_fill.scan_command_unknown', 'arm_wax_fill_runs', loopId, { cycle: cycle.index, scanCommandId: cycle.scanCommandId });
				await patchCycle(loopId, cycle.index, { scanCommandId: null });
				cycle.scanCommandId = null;
			} else {
				const why = e instanceof Error ? e.message : String(e);
				await patchCycle(loopId, cycle.index, { scanReadAt: new Date() });
				return { pending: false, loop: await enterFailRoute(user, loopId, cycle, 'scan', `the scanner could not be read: ${why}`) };
			}
		}
		if (cycle.scanCommandId && answer) {
			if (!answer.done) return { pending: true, loop: (await getLoop(loopId))! };
			const body = answer.body ?? {};
			viaDaemon = true;
			await audit(user, 'arm_wax_fill.scan_at_pause', 'arm_wax_fill_runs', loopId, { cycle: cycle.index, pause: body.pause ?? null, runStatus: body.runStatus ?? null, waitedMs: body.waitedMs ?? null, attempts: body.attempts ?? null, error: body.error ?? null });
			if (!body.pause) {
				// Never reached the scan position: the run ended, is paused elsewhere, or the wait ran out.
				const status = String(body.runStatus ?? '');
				if (OT2_RUN_TERMINAL.has(status)) return { pending: false, loop: await runEndedMidLoop(user, loop, cycle, 'scan', status) };
				await patchCycle(loopId, cycle.index, { scanReadAt: new Date() });
				return { pending: false, loop: await enterFailRoute(user, loopId, cycle, 'scan', `the OT-2 did not reach the scan position: ${body.error ?? 'no answer from the daemon'}`) };
			}
			barcode = String(body.barcode ?? '').trim();
			raw = String(body.raw ?? '');
		}
	}
	if (!viaDaemon) {
		const r = await awaitPause(user, loop, robot, { kind: 'AT_SCAN', cart: cycle.index });
		if (!r.done && r.terminal) return { pending: false, loop: await runEndedMidLoop(user, loop, cycle, 'scan', r.terminal) };
		if (!r.done) return { pending: true, loop: (await getLoop(loopId))! };
		try {
			const body = await bridgeCommand(robot, user, 'read_scanner', { timeoutS: SCAN_READ_WINDOW_S }, 45_000);
			barcode = String(body?.barcode ?? '').trim();
			raw = String(body?.raw ?? '');
		} catch (e) {
			const why = e instanceof Error ? e.message : String(e);
			await patchCycle(loopId, cycle.index, { scanReadAt: new Date() });
			return { pending: false, loop: await enterFailRoute(user, loopId, cycle, 'scan', `the scanner could not be read: ${why}`) };
		}
	}
	await patchCycle(loopId, cycle.index, { scanReadAt: new Date() });
	await audit(user, 'arm_wax_fill.scan_read', 'arm_wax_fill_runs', loopId, { cycle: cycle.index, barcode: barcode || null, raw: raw.slice(0, 200) });
	if (!barcode) return { pending: false, loop: await enterFailRoute(user, loopId, cycle, 'scan', 'the scanner read nothing') };
	// BARCODE PRESENT ONLY (Alejandro, 2026-11-06; Setup's box):
	// the scan only asks whether a barcode is there. Whatever it reads passes —
	// an unknown cart, a bucket label, a cart at any status — and nothing is
	// looked up or changed. Only an empty read fails.
	const settings = await getSettings();
	const presenceOnly = scanPresenceOnly(settings);
	const problem = presenceOnly ? null : await cartScanProblem(barcode, settings.testMode);
	if (problem) return { pending: false, loop: await enterFailRoute(user, loopId, cycle, 'scan', problem, { barcode }) };
	await patchCycle(loopId, cycle.index, { step: 'decide', barcode });
	await audit(user, 'arm_wax_fill.cycle_scan', 'arm_wax_fill_runs', loopId, { cycle: cycle.index, barcode, presenceOnly, checked: !presenceOnly });
	return { pending: false, loop: (await getLoop(loopId))! };
}

/**
 * Why a barcode the scanner read cannot be filled, or null if it can. The
 * rules attachCart enforces at the fill, checked at the scan so a wrong cart
 * takes the fail route instead of failing the loop with the cart on the stage.
 * Not called when Setup's barcode-present-only box is on (any barcode passes there).
 */
async function cartScanProblem(barcode: string, testMode: boolean): Promise<string | null> {
	const cart = (await CartridgeRecord.findById(barcode).select('_id status').lean()) as any;
	if (!cart) {
		const labels = await findBucketLabels([barcode]);
		if (labels.size > 0) return `${barcode} is the label on bucket ${[...labels.values()][0]}, not a cartridge.`;
		if (testMode) return null; // synthesised as a backed cart at the fill
		return `Cartridge ${barcode} is not in the system (a cart exists once it is scanned into a production bucket; test mode in Setup synthesises test carts).`;
	}
	if (cart.status !== 'backing') return `Cartridge ${barcode} is at "${cart.status ?? '(none)'}" — only backed carts (status backing) can be wax filled.`;
	return null;
}

/**
 * Step 3: the cart is good — put it on the wax run (production: drawn from its
 * bucket, wax_filling; barcode present only: checked only) and tell the protocol to fill.
 * A cart the bucket side refuses takes the fail route from here (the gantry is
 * still at the scan position; the skip brings it back to the tube first).
 */
export async function cycleDecide(user: User, loopId: string): Promise<LoopView> {
	const { loop, cycle } = await runningLoop(loopId);
	expectStep(cycle, 'decide');
	if (!cycle.barcode) throw new ArmWaxFillError('This cycle has no scanned barcode.', 409);
	if (cycle.fillSeq) return (await getLoop(loopId))!; // a retry after a reload
	const settings = await getSettings();
	const robot = await loopRobot(loop);
	if (scanPresenceOnly(settings)) {
		// Setup's Accept Any Barcode, Record Nothing: the barcode was read at the scan and that is all that happens to the cart.
		await audit(user, 'arm_wax_fill.presence_only_cart', 'arm_wax_fill_runs', loopId, {
			cycle: cycle.index,
			waxRunId: loop.waxRunId ?? null,
			barcode: cycle.barcode,
			touched: false
		});
	} else {
		try {
			await attachCart(user, loop, String(loop.waxRunId), cycle.barcode, settings.testMode, loop.cartPosition);
			await WaxFillingRun.updateOne({ _id: loop.waxRunId }, { $addToSet: { cartridgeIds: cycle.barcode } });
		} catch (err) {
			return enterFailRoute(user, loopId, cycle, 'decide', err instanceof Error ? err.message : String(err), { barcode: cycle.barcode });
		}
	}
	const seq = await writeInstruction(user, loop, robot, 'fill', cycle.index, cycle.barcode);
	await resumeRun(robot, String(loop.opentronsRunId));
	await patchCycle(loopId, cycle.index, { step: 'fill', fillSeq: seq, waxRunId: loop.waxRunId ?? null, opentronsRunId: loop.opentronsRunId ?? null });
	await audit(user, 'arm_wax_fill.cycle_fill', 'arm_wax_fill_runs', loopId, { cycle: cycle.index, seq, waxRunId: loop.waxRunId ?? null, opentronsRunId: loop.opentronsRunId ?? null, barcode: cycle.barcode });
	return (await getLoop(loopId))!;
}

/**
 * Step 3b: the fill is the protocol's — wait for `ARM FILLED <i>` (the final
 * row filled, 2026-11-05), or `ARM CLEAR <i>` / `ARM PARKED <i+1>` on a protocol
 * that does not announce it (back to the tube, re-aspirate, park). The run
 * ending instead means the fill did not finish: the end is recorded, the wax
 * run cancelled, the loop fails.
 */
export async function cycleFillWait(user: User, loopId: string): Promise<{ pending: boolean; loop: LoopView }> {
	const { loop, cycle } = await runningLoop(loopId);
	expectStep(cycle, 'fill');
	const robot = await loopRobot(loop);
	// Done as soon as the run announces 'ARM FILLED <i>' (final row filled) or 'ARM CLEAR <i>' (left the stage, at the tube); PARKED <i+1> also counts.
	const r = await awaitPause(user, loop, robot, { kind: 'PARKED', cart: cycle.index + 1, orClear: cycle.index, orFilled: cycle.index, uninstructed: true });
	if (!r.done && r.terminal) return { pending: false, loop: await runEndedMidLoop(user, loop, cycle, 'fill', r.terminal) };
	if (!r.done) return { pending: true, loop: (await getLoop(loopId))! };
	await patchCycle(loopId, cycle.index, { step: 'withdraw', filledAt: new Date() });
	await audit(user, 'arm_wax_fill.cycle_filled', 'arm_wax_fill_runs', loopId, { cycle: cycle.index, waxRunId: loop.waxRunId ?? null, barcode: cycle.barcode ?? null, message: r.read.message, marker: r.read.last ? `${r.read.last.kind}${r.read.last.cart ? ` ${r.read.last.cart}` : ''}` : null });
	await audit(user, 'arm_wax_fill.run_parked', 'arm_wax_fill_runs', loopId, { cycle: cycle.index, before: 'withdraw', message: r.read.message });
	return { pending: false, loop: (await getLoop(loopId))! };
}

// ── the fail route ────────────────────────────────────────────────────────

/** The cycle leaves the happy path: step 'fail' with the reason on it; the skip and the fail animation are next. */
async function enterFailRoute(user: User, loopId: string, cycle: any, failedStep: FailRouteStep, reason: string, extra: Record<string, unknown> = {}): Promise<LoopView> {
	const msg = String(reason ?? 'failed').slice(0, 2000);
	await patchCycle(loopId, cycle.index, { step: 'fail', failedStep, error: msg, ...extra });
	await audit(user, 'arm_wax_fill.cycle_fail_route', 'arm_wax_fill_runs', loopId, { cycle: cycle.index, failedStep, error: msg, ...extra });
	return (await getLoop(loopId))!;
}

/**
 * Fail route, part 1: the gantry is at the scan position — send `skip` so the
 * protocol lifts, returns to the tube and parks (`ARM PARKED <i+1>`); only then
 * may the arm take the cart away. Bounded; `pending` until the run is parked.
 */
export async function cycleFailPrepare(user: User, loopId: string): Promise<{ pending: boolean; loop: LoopView }> {
	const { loop, cycle } = await runningLoop(loopId);
	expectStep(cycle, 'fail');
	const robot = await loopRobot(loop);
	if (!cycle.skipSeq) {
		const seq = await writeInstruction(user, loop, robot, 'skip', cycle.index, null);
		await resumeRun(robot, String(loop.opentronsRunId));
		await patchCycle(loopId, cycle.index, { skipSeq: seq });
		await audit(user, 'arm_wax_fill.cycle_skip_sent', 'arm_wax_fill_runs', loopId, { cycle: cycle.index, seq });
	}
	const r = await awaitPause(user, loop, robot, { kind: 'PARKED', cart: cycle.index + 1, orClear: cycle.index, uninstructed: true });
	if (!r.done && r.terminal) return { pending: false, loop: await runEndedMidLoop(user, loop, cycle, 'fail', r.terminal) };
	if (r.done) await audit(user, 'arm_wax_fill.run_parked', 'arm_wax_fill_runs', loopId, { cycle: cycle.index, before: 'fail', message: r.read.message });
	return { pending: !r.done, loop: (await getLoop(loopId))! };
}

/** Fail route, part 2: the arm MOVES through the fail animation — only while the run is parked. */
export async function cycleFail(user: User, loopId: string): Promise<{ play: PlayResult; cycle: number }> {
	const { loop, cycle } = await runningLoop(loopId);
	expectStep(cycle, 'fail');
	if (!cycle.skipSeq) throw new ArmWaxFillError('The skip instruction has not been sent yet — the gantry may still be over the stage.', 409);
	const robot = await loopRobot(loop);
	await assertArmMayMove(robot, loop, afterCartWant(cycle.index), 'play the fail animation', { uninstructed: true });
	await assertReadyToReplay(user, loopId, cycle, animRef(loop.failAnimation), 'fail animation');
	const playedAt = new Date();
	const p = await play(user, animRef(loop.failAnimation), 'fail');
	await patchCycle(loopId, cycle.index, { failArmRunId: p.runId, failPlayedAt: playedAt, failPlannedS: p.durationS });
	await audit(user, 'arm_wax_fill.cycle_fail', 'arm_wax_fill_runs', loopId, { cycle: cycle.index, failedStep: cycle.failedStep ?? null, armRunId: p.runId, durationS: p.durationS });
	return { play: p, cycle: cycle.index };
}

/**
 * The fail animation ended: THIS LOOP is skipped (the cart is off the stage
 * again) and the run goes on to the next cart (Alejandro, 2026-10-30 — a fail
 * no longer ends the run). The protocol already parked for the next cart after
 * the skip. On the run's last loop, or after Stop, `end` goes to the protocol
 * and the run completes with its skipped count; loopFinish records the OT-2
 * run's end.
 */
export async function cycleFailDone(user: User, loopId: string): Promise<LoopView> {
	const { loop, cycle } = await runningLoop(loopId);
	expectStep(cycle, 'fail');
	await assertArrived(user, loopId, cycle, animRef(loop.failAnimation), 'fail animation', cycle.failArmRunId ?? null);
	await recordArmLoopStep({ step: 'fail', loopId, cart: cycle.index, startedAt: cycle.failPlayedAt, plannedS: cycle.failPlannedS, animation: loop.failAnimation?.name ?? null, user });
	const now = new Date();
	const failedStep = cycle.failedStep ?? 'scan';
	const msg = cycle.error ?? 'failed';
	const skippedRuns = Number(loop.skippedRuns ?? 0) + 1;
	await patchCycle(loopId, cycle.index, { step: 'skipped', endedAt: now });
	const finished = Number(cycle.index) >= Number(loop.requestedRuns);
	const skipped = { cycle: cycle.index, step: failedStep, error: msg, failArmRunId: cycle.failArmRunId ?? null, skippedRuns, completedRuns: Number(loop.completedRuns ?? 0) };
	if (finished || loop.stopRequested) {
		await ArmWaxFillRun.updateOne({ _id: loopId }, { $set: { skippedRuns, status: finished ? 'completed' : 'stopped', endedAt: now } });
		if (!loop.ending) {
			const robot = await loopRobot(loop);
			const endNote = await sendEnd(user, loop, robot, cycle.index);
			if (endNote) await ArmWaxFillRun.updateOne({ _id: loopId }, { $set: { error: endNote } });
		}
		await audit(user, 'arm_wax_fill.loop_skipped', 'arm_wax_fill_runs', loopId, { ...skipped, last: true });
		await audit(user, finished ? 'arm_wax_fill.loop_complete' : 'arm_wax_fill.loop_stopped', 'arm_wax_fill_runs', loopId, { completedRuns: Number(loop.completedRuns ?? 0), skippedRuns, requestedRuns: loop.requestedRuns });
		return (await getLoop(loopId))!;
	}
	await ArmWaxFillRun.updateOne({ _id: loopId }, { $set: { skippedRuns }, $push: { cycles: { index: cycle.index + 1, step: 'grab', startedAt: now } } });
	await audit(user, 'arm_wax_fill.loop_skipped', 'arm_wax_fill_runs', loopId, { ...skipped, next: cycle.index + 1 });
	return (await getLoop(loopId))!;
}

/**
 * Put the scanned cart on the cycle's wax run the way the wax wizard's
 * loadDeck does for a deck: it must exist at `backing` (or be synthesised in
 * test mode), it is drawn out of its backed bucket pass, and it goes to
 * `wax_filling` pointing at the run — which is what the finish's
 * advanceCartsToWaxFilled looks for.
 */
async function attachCart(user: User, loop: any, waxRunId: string, barcode: string, testMode: boolean, cartPosition: number) {
	const cart = (await CartridgeRecord.findById(barcode).select('_id status waxFilling.runId backing.synthetic').lean()) as any;
	const now = new Date();
	if (!cart) {
		if (!testMode) {
			throw new ArmWaxFillError(
				`Cartridge ${barcode} is not in the system. A cart exists once it is scanned into a production bucket; or turn on test mode in Setup to synthesise test carts.`
			);
		}
		const labels = await findBucketLabels([barcode]);
		if (labels.size > 0) throw new ArmWaxFillError(`${barcode} is the label on bucket ${[...labels.values()][0]}, not a cartridge.`, 409);
		await CartridgeRecord.updateOne(
			{ _id: barcode },
			{ $setOnInsert: { _id: barcode, status: 'backing', 'backing.operator': opRef(user), 'backing.recordedAt': now, 'backing.synthetic': true } },
			{ upsert: true }
		);
		await audit(user, 'arm_wax_fill.synthetic_cart', 'cartridge_records', barcode, { loopId: String(loop._id), waxRunId, testMode: true });
	} else if (cart.status === 'wax_filling' && cart.waxFilling?.runId === waxRunId) {
		return; // a retry of this very cycle
	} else if (cart.status !== 'backing') {
		throw new ArmWaxFillError(`Cartridge ${barcode} is at "${cart.status ?? '(none)'}" — only backed carts (status backing) can be wax filled.`, 409);
	}
	const cycles = (await BucketCycle.find({ status: 'open', cartridgeIds: barcode }).select('_id bucketId cycleNumber').lean()) as any[];
	for (const cyc of cycles) {
		try {
			await consumeCarts({ cycleId: String(cyc._id), barcodes: [barcode], waxRunId, user: opRef(user) });
		} catch (e) {
			if (e instanceof BucketError) throw new ArmWaxFillError(`Bucket ${cyc.bucketId} #${cyc.cycleNumber}: ${e.message}`, e.status);
			throw e;
		}
	}
	await CartridgeRecord.updateOne(
		{ _id: barcode },
		{
			$set: {
				status: 'wax_filling',
				'waxFilling.runId': waxRunId,
				'waxFilling.robotId': loop.robot?._id ?? null,
				'waxFilling.robotName': loop.robot?.name ?? null,
				'waxFilling.deckPosition': cartPosition,
				'waxFilling.operator': opRef(user)
			}
		}
	);
}

/** The loop's run start never reached the robot: free the wax run again (no cart is on it yet). */
async function revertUnstartedWaxRun(user: User, waxRunId: string, reason: string) {
	const run = (await WaxFillingRun.findById(waxRunId).select('status opentronsRunId').lean()) as any;
	if (!run || run.opentronsRunId) return;
	await WaxFillingRun.updateOne({ _id: waxRunId }, { $set: { status: 'aborted', abortReason: reason, runEndTime: new Date() } });
	await audit(user, 'arm_wax_fill.wax_run_reverted', 'wax_filling_runs', waxRunId, { reason });
}

/**
 * Every param_* the form carries must sit inside the min/max the robot's
 * protocol schema declares for it. The OT-2 does not refuse an out-of-range
 * run-time parameter cleanly: POST /runs dies with a bare 500 "unhandled
 * errors in a TaskGroup" (2026-10-30: the taught scan Z of 200.1 against a
 * 200.0 maximum). Say which value and which bound instead.
 */
async function assertFormWithinSchema(robotId: string, form: FormData): Promise<void> {
	const entry = await currentProtocolEntry(robotId, 'wax-filling').catch(() => null);
	const schema = ((entry?.parametersSchema ?? []) as any[]).filter((p) => p && typeof p.variableName === 'string');
	const problems: string[] = [];
	for (const def of schema) {
		if (def.type !== 'int' && def.type !== 'float') continue;
		const raw = form.get(`param_${def.variableName}`);
		if (raw === null) continue;
		const v = Number(raw.toString());
		if (!Number.isFinite(v)) {
			problems.push(`${def.variableName} = "${raw}" is not a number`);
			continue;
		}
		const min = Number(def.min);
		const max = Number(def.max);
		if ((Number.isFinite(min) && v < min) || (Number.isFinite(max) && v > max)) {
			problems.push(`${def.variableName} = ${v} is outside the protocol's ${Number.isFinite(min) ? min : '…'}–${Number.isFinite(max) ? max : '…'} range`);
		}
	}
	if (problems.length) {
		throw new ArmWaxFillError(
			`The run was not started: ${problems.join('; ')}. Either re-teach that value on the Stage Calibration tab or deploy the current stage .py (its limits may be wider than the one on the robot).`,
			409
		);
	}
}

/**
 * The run-time parameters of the loop's one run: the taught, tip-neutral cart
 * location, the stage rotation, the dispense depth, the per-hole corrections,
 * the taught scan position (arm_scan_x/y/z), how many carts the run serves
 * (cartridges) and whether the tip rack is new (tiprack_refilled: the protocol
 * starts from A1 and resets its tracker). computeRunParameters only reads the
 * RTPs the robot's schema declares, so nothing else is sent.
 */
function loopRunForm(
	waxRunId: string,
	protocol: ProtocolView,
	calibration: CalibrationView,
	requestedRuns: number,
	settings: SettingsView,
	tiprackRefilled = false
): FormData {
	const form = new FormData();
	form.set('param_tiprack_refilled', tiprackRefilled ? 'true' : 'false');
	// Which rows to fill (the carriage line's checkboxes, declared by the current stage .py).
	for (const c of CHANNELS) form.set(`param_${c.rtp}`, settings.channels[c.key] ? 'true' : 'false');
	// Wax per gate (Setup, 2026-11-09).
	for (const g of GATES) form.set(`param_${g.rtp}`, String(settings.gateVolumes[g.key]));
	form.set('runId', waxRunId);
	form.set('opentronsProtocolId', protocol.opentronsProtocolId);
	const cl = calibration.cartLocation!;
	form.set('param_arm_cart_x', String(cl.x));
	form.set('param_arm_cart_y', String(cl.y));
	form.set('param_arm_cart_z', String(cl.z));
	form.set('param_arm_cart_rotation_deg', String(calibration.stageRotationDeg));
	form.set('param_dispense_depth', String(calibration.dispenseDepth!.mm));
	for (const h of calibration.holes ?? []) {
		const p = holeOffsetParamNames(h.index);
		form.set(`param_${p.dx}`, String(h.offset.dx));
		form.set(`param_${p.dy}`, String(h.offset.dy));
		form.set(`param_${p.dz}`, String(h.offset.dz));
	}
	const sp = calibration.scanPosition!;
	form.set('param_arm_scan_x', String(sp.x));
	form.set('param_arm_scan_y', String(sp.y));
	form.set('param_arm_scan_z', String(sp.z));
	form.set('param_cartridges', String(requestedRuns));
	// Setup's Skip Tip Calibration Error (2026-12-09): the probe's switches are stood in for. Sent only to a .py that declares it.
	form.set('param_skip_tip_cal_error', settings.skipTipCalError ? 'true' : 'false');
	return form;
}

/**
 * Step 4: the arm MOVES through the withdraw animation — as soon as the run has
 * announced 'ARM FILLED <i>' (the final row filled; 2026-11-05) or 'ARM CLEAR
 * <i>', or once it is parked for the next cart. On the loop's last cart `end`
 * goes out first (it needs the park: an instruction + resume), so the
 * protocol's tip-to-trash and home overlap the withdraw (the trash and home
 * are neither the calibrator nor the stage).
 */
export async function cycleWithdraw(user: User, loopId: string): Promise<{ play: PlayResult; cycle: number; endSent: boolean; endNote: string | null; chainedGrab: boolean }> {
	const { loop, cycle } = await runningLoop(loopId);
	expectStep(cycle, 'withdraw');
	const robot = await loopRobot(loop);
	const last = Number(cycle.index) >= Number(loop.requestedRuns) || !!loop.stopRequested;
	let endNote: string | null = null;
	if (last) {
		// `end` is an instruction + resume, which needs the run PAUSED: wait for the
		// park (a few seconds after CLEAR), send it, then the withdraw overlaps the
		// protocol's tip-to-trash and home.
		const w = await awaitPause(user, loop, robot, { kind: 'PARKED', cart: cycle.index + 1, uninstructed: true });
		if (!w.done && w.terminal) throw new ArmWaxFillError(`The OT-2 run ended ${w.terminal} before the last cart's park — the arm will not withdraw. Press STOP RUN.`, 409);
		endNote = await sendEnd(user, loop, robot, cycle.index);
	} else {
		await assertArmMayMove(robot, loop, withdrawWant(cycle.index), 'withdraw', { uninstructed: true });
	}
	// Another cart follows: play the withdraw AND the next grab as ONE path (one
	// play, one end-of-play tail). The gate is the same for both — parked for the
	// next cart, CLEAR of this one, or FILLED (2026-11-05) — the grab half plays a
	// whole withdraw later, by which time the gantry has long been at the tube
	// (CLEAR follows FILLED within seconds); the OT-2 stays in the tube throughout.
	const withdrawRef = animRef(loop.withdrawAnimation);
	const grabRef = animRef(loop.grabAnimation);
	// A replay after a miss: only from the withdraw's start pose, and never chained.
	await assertReadyToReplay(user, loopId, cycle, withdrawRef, 'withdraw');
	let chainedGrab = !last && !cycle.arrivalMiss && (await getSettings()).chainGrab && !!withdrawRef && !!grabRef;
	let p: PlayResult;
	const playedAt = new Date();
	if (chainedGrab) {
		try {
			p = await playChain(user, [withdrawRef!, grabRef!], `${withdrawRef!.name ?? 'withdraw'} + ${grabRef!.name ?? 'grab'}`);
		} catch (err) {
			if (err instanceof AnimateError) throw new ArmWaxFillError(`withdraw + grab: ${err.message}`, err.status);
			throw err;
		}
	} else {
		chainedGrab = false;
		p = await play(user, withdrawRef, 'withdraw');
	}
	await patchCycle(loopId, cycle.index, { withdrawArmRunId: p.runId, chainedGrab, withdrawPlayedAt: playedAt, withdrawPlannedS: p.durationS });
	await audit(user, 'arm_wax_fill.cycle_withdraw', 'arm_wax_fill_runs', loopId, { cycle: cycle.index, armRunId: p.runId, durationS: p.durationS, last, endSent: last && !endNote, chainedGrab });
	return { play: p, cycle: cycle.index, endSent: last && !endNote, endNote, chainedGrab };
}

/**
 * A loop started at the WITHDRAW (a filled cart already on the stage): once the
 * run is parked (PARKED 1), the protocol's cart 1 is skipped — it goes back to
 * the tube and parks `ARM PARKED 2` — so its cart count and the loop's cycle
 * index stay in step, and the arm withdraws under the same gate as any other
 * cart (parked for the next one, or CLEAR of this one). Bounded; `pending`
 * until the run is parked again. Idempotent after a reload (skipSeq).
 */
export async function cycleSkipAhead(user: User, loopId: string): Promise<{ pending: boolean; loop: LoopView }> {
	const { loop, cycle } = await runningLoop(loopId);
	expectStep(cycle, 'withdraw');
	if (Number(cycle.index) !== 1 || loop.startStep !== 'withdraw') throw new ArmWaxFillError('Only the first cart of a loop started at the withdraw is skipped ahead.', 409);
	const robot = await loopRobot(loop);
	if (!cycle.skipSeq) {
		await assertArmMayMove(robot, loop, { parked: 1 }, 'skip the first cart', { uninstructed: true });
		const seq = await writeInstruction(user, loop, robot, 'skip', 1, null);
		await resumeRun(robot, String(loop.opentronsRunId));
		await patchCycle(loopId, 1, { skipSeq: seq });
		await audit(user, 'arm_wax_fill.cycle_skip_sent', 'arm_wax_fill_runs', loopId, { cycle: 1, seq, startStep: 'withdraw' });
	}
	const r = await awaitPause(user, loop, robot, { kind: 'PARKED', cart: 2, orClear: 1, uninstructed: true });
	if (!r.done && r.terminal) return { pending: false, loop: await runEndedMidLoop(user, loop, cycle, 'withdraw', r.terminal) };
	if (r.done) await audit(user, 'arm_wax_fill.run_parked', 'arm_wax_fill_runs', loopId, { cycle: 1, before: 'withdraw', message: r.read.message });
	return { pending: !r.done, loop: (await getLoop(loopId))! };
}

/** The withdraw play ended: the cycle is done; the next one starts, or the loop ends and the run is finishing. */
export async function cycleWithdrawDone(user: User, loopId: string): Promise<{ loop: LoopView; next: boolean }> {
	const { loop, cycle } = await runningLoop(loopId);
	expectStep(cycle, 'withdraw');
	const chained = !!cycle.chainedGrab;
	await assertArrived(user, loopId, cycle, animRef(chained ? loop.grabAnimation : loop.withdrawAnimation), chained ? 'withdraw + grab' : 'withdraw', cycle.withdrawArmRunId ?? null);
	await recordArmLoopStep({
		step: chained ? 'withdraw_grab' : 'withdraw',
		loopId,
		cart: cycle.index,
		startedAt: cycle.withdrawPlayedAt,
		plannedS: cycle.withdrawPlannedS,
		animation: chained ? [loop.withdrawAnimation?.name, loop.grabAnimation?.name].filter(Boolean).join(' + ') || null : (loop.withdrawAnimation?.name ?? null),
		user
	});
	const now = new Date();
	// A loop started at the withdraw: its first cart was filled before the loop, so it is not counted here.
	const completedRuns = Number(loop.completedRuns ?? 0) + (Number(cycle.index) === 1 && loop.startStep === 'withdraw' ? 0 : 1);
	await patchCycle(loopId, cycle.index, { step: 'done', endedAt: now });
	const finished = Number(cycle.index) >= Number(loop.requestedRuns);
	// A stop asked during a chained play: the next cart is already on the stage, so
	// it is scanned, filled and withdrawn first — its withdraw is then the last.
	if (finished || (loop.stopRequested && !chained)) {
		await ArmWaxFillRun.updateOne({ _id: loopId }, { $set: { completedRuns, status: finished ? 'completed' : 'stopped', endedAt: now } });
		// Stop requested during this withdraw: the end has not gone out yet.
		if (!loop.ending) {
			const robot = await loopRobot(loop);
			const endNote = await sendEnd(user, loop, robot, cycle.index);
			if (endNote) await ArmWaxFillRun.updateOne({ _id: loopId }, { $set: { error: endNote } });
		}
		await audit(user, finished ? 'arm_wax_fill.loop_complete' : 'arm_wax_fill.loop_stopped', 'arm_wax_fill_runs', loopId, { completedRuns, skippedRuns: Number(loop.skippedRuns ?? 0), requestedRuns: loop.requestedRuns });
		return { loop: (await getLoop(loopId))!, next: false };
	}
	// A chained play already grabbed the next cart: that cycle starts at the scan.
	const nextCycle = chained
		? { index: cycle.index + 1, step: 'scan', startedAt: now, grabArmRunId: cycle.withdrawArmRunId ?? null }
		: { index: cycle.index + 1, step: 'grab', startedAt: now };
	await ArmWaxFillRun.updateOne({ _id: loopId }, { $set: { completedRuns }, $push: { cycles: nextCycle } });
	await audit(user, 'arm_wax_fill.cycle_done', 'arm_wax_fill_runs', loopId, { cycle: cycle.index, completedRuns, next: cycle.index + 1, chainedGrab: chained });
	return { loop: (await getLoop(loopId))!, next: true };
}

/**
 * After `end`: wait for the run to finish (tip to the trash, home) and record
 * its end on the wax run — a succeeded run advances the carts it filled to
 * wax_filled and completes. Works whatever
 * the loop's final status. Bounded; `done` false means call again.
 */
export async function loopFinish(user: User, loopId: string): Promise<{ done: boolean; status: string | null; loop: LoopView }> {
	await connectDB();
	const loop = (await ArmWaxFillRun.findById(loopId).lean()) as any;
	if (!loop) throw new ArmWaxFillError('Loop not found.', 404);
	if (loop.runFinished) return { done: true, status: loop.opentronsRunFinalStatus ?? null, loop: loopView(loop) };
	if (!loop.ending) throw new ArmWaxFillError('The loop has not sent its end instruction yet.', 409);
	if (!loop.opentronsRunId) {
		await ArmWaxFillRun.updateOne({ _id: loopId }, { $set: { runFinished: true } });
		return { done: true, status: null, loop: (await getLoop(loopId))! };
	}
	const robot = await loopRobot(loop);
	const deadline = Date.now() + waitBudgetMs();
	let status: string | null = null;
	for (;;) {
		const r = await readRunPause(robot, String(loop.opentronsRunId));
		if (OT2_RUN_TERMINAL.has(r.status)) {
			status = r.status;
			break;
		}
		if (r.pause?.kind === 'NO_INSTRUCTION') {
			// Resumed from outside before the end record landed: send it again.
			await writeInstruction(user, loop, robot, 'end', r.pause.cart, null);
			await resumeRun(robot, String(loop.opentronsRunId));
		}
		if (Date.now() >= deadline) return { done: false, status: null, loop: (await getLoop(loopId))! };
		await waitMs(AWAIT_POLL_MS);
	}
	let note = '';
	let advanced: number | null = null;
	if (loop.waxRunId) {
		const fin = await recordRunFinishedQueue('wax', String(loop.waxRunId), status, user).catch((e) => ({ fail: { status: 500, error: (e as Error).message } }));
		if (isActionFail(fin)) note += ` The wax run's end could not be recorded (${fin.fail.error}).`;
		else advanced = (fin as any).advanced ?? null;
		if (status !== 'succeeded') {
			const stop = await stopRunQueue('wax', 'cancel', String(loop.waxRunId), { reason: `Robot-arm wax fill: robot run ended ${status} after the last cart` }, user).catch((e) => ({
				fail: { status: 500, error: (e as Error).message }
			}));
			if (isActionFail(stop)) note += ` The wax run could not be cancelled automatically (${stop.fail.error}) — cancel it on the Robots page.`;
		}
	}
	const set: Record<string, unknown> = { runFinished: true, opentronsRunFinalStatus: status };
	if (status !== 'succeeded' || note) set.error = [loop.error, status !== 'succeeded' ? `The robot run ended ${status} after the last cart.` : '', note.trim()].filter(Boolean).join(' ');
	await ArmWaxFillRun.updateOne({ _id: loopId }, { $set: set });
	await audit(user, 'arm_wax_fill.loop_run_finished', 'arm_wax_fill_runs', loopId, { status, waxRunId: loop.waxRunId ?? null, opentronsRunId: loop.opentronsRunId, advanced, loopStatus: loop.status });
	// Every command of the ended run into the Movement Log; what the budget leaves, the Movement Log page reads on its next load.
	await syncOt2Robot(String(loop.robot?._id ?? ''), { runId: String(loop.opentronsRunId), budgetMs: 10_000 });
	await recordPiLoopEvents(loop);
	afterLoopEnded(user, loopId);
	return { done: true, status, loop: (await getLoop(loopId))! };
}

/**
 * Stop. While the OT-2 is filling, the fill and the withdraw still run (a
 * half-filled cart is worse than one more cycle) and the loop ends after them
 * — `end` goes out before that withdraw. At any other step the loop ends now:
 * the arm's play is stopped where it is if it is moving, and `end` is sent so
 * the protocol trashes its tip and homes (allowed beside a stopped or moving
 * arm: the trash and home are neither the calibrator nor the stage).
 */
export async function stopLoop(user: User, loopId: string): Promise<{ loop: LoopView; stoppedArm: boolean; torqueOn: boolean | null; endSent: boolean; note: string | null; message: string | null }> {
	const { loop, cycle } = await runningLoop(loopId);
	await ArmWaxFillRun.updateOne({ _id: loopId }, { $set: { stopRequested: true } });
	let stoppedArm = false;
	let torqueOn: boolean | null = null;
	let endSent = false;
	let note: string | null = null;
	let message: string | null = null;
	if (cycle.step === 'withdraw') {
		// The withdraw finishes (halting it mid-path could leave the cart in the
		// gripper); the loop ends after it. Chained, the play is also grabbing the
		// next cart: that cart is scanned, filled and withdrawn before the end
		// (cycleWithdrawDone, 2026-11-04).
		message = cycle.chainedGrab
			? 'Stop requested — the arm finishes the withdraw and the grab of the next cart; that cart is filled and withdrawn, then the run ends.'
			: 'Stop requested — the withdraw finishes first, then the run ends.';
	} else if (['grab', 'scan', 'decide', 'fail'].includes(cycle.step)) {
		if (cycle.step !== 'scan' && cycle.step !== 'decide') {
			const active = await playbackActive().catch(() => null);
			if (active) {
				const s = await stopPlayback(user);
				stoppedArm = true;
				torqueOn = s.torqueOn;
			}
		}
		await patchCycle(loopId, cycle.index, { step: 'stopped', endedAt: new Date() });
		await ArmWaxFillRun.updateOne({ _id: loopId }, { $set: { status: 'stopped', endedAt: new Date() } });
		if (!loop.ending && loop.opentronsRunId) {
			const robot = await getRobot(String(loop.robot?._id ?? '')).catch(() => null);
			note = robot ? await sendEnd(user, loop, robot, cycle.index) : 'The OT-2 is not registered — the robot run was left as it is.';
			endSent = !note;
			if (note) await ArmWaxFillRun.updateOne({ _id: loopId }, { $set: { error: note } });
		}
	}
	await audit(user, 'arm_wax_fill.stop', 'arm_wax_fill_runs', loopId, { cycle: cycle.index, step: cycle.step, stoppedArm, torqueOn, endSent, note, chainedGrab: !!cycle.chainedGrab });
	return { loop: (await getLoop(loopId))!, stoppedArm, torqueOn, endSent, note, message };
}

/**
 * Force reset (the Robots board's "Reset" for this line). Ends the running
 * loop NOW whatever step it is at — the arm's play is stopped if it is moving
 * — so the page can then force the OT-2 back to idle over the ordinary
 * /force-reset route (which aborts the one-cart WaxFillingRun and clears the
 * robot's own run). Nothing to end is not an error: the OT-2 side still runs.
 */
/**
 * After the loop's run has ended (2026-11-20), off the response: its fill profile
 * is saved (the robot keeps only its last runs), then the robot's old runs and
 * unused protocols are pruned so the next start's POST /runs does not delete one.
 */
function afterLoopEnded(user: User, loopId: string): void {
	if (process.env.VITEST) return;
	afterResponse(
		(async () => {
			await saveFillProfile(loopId);
			const d = (await ArmWaxFillRun.findById(loopId).select('robot').lean()) as any;
			const robot = await getRobot(String(d?.robot?._id ?? '')).catch(() => null);
			if (!robot) return;
			const r = await pruneRobotStore(robot);
			if (r.runsDeleted.length || r.protocolsDeleted.length || r.errors.length) {
				await audit(user, 'arm_wax_fill.robot_pruned', 'opentrons_robots', String(robot._id), { loopId, runsDeleted: r.runsDeleted, protocolsDeleted: r.protocolsDeleted, errors: r.errors });
			}
		})().catch(() => undefined)
	);
}

/** The cycle's step timestamps; the latest says how long the step had been pending. */
const CYCLE_TIMES = ['startedAt', 'gantryHomedForGrabAt', 'grabPlayedAt', 'scanReadAt', 'filledAt', 'gantryHomedForWithdrawAt', 'withdrawPlayedAt', 'gantryHomedForFailAt', 'failPlayedAt'] as const;

/** The Pi driver's status at the stop, trimmed for the loop record. */
export type PiDriverAtStop = Record<string, unknown> | null;

/**
 * What the loop was doing when STOP RUN or Reset ended it (2026-11-20): 9 of 10
 * loops on 2026-11-19 ended "halted by the operator" and nothing said at what.
 * The step and how long it had been pending, the OT-2 run's state and last
 * marker (read as the stop began, before the cancel lands), BIMS's last loop
 * event, and the arm Pi driver's step. Bounded (~5 s) and never throws.
 */
async function stopSnapshot(loop: any, cycle: any, how: 'halt' | 'reset', piDriver: PiDriverAtStop, run: Promise<RunPauseRead | null>): Promise<Record<string, unknown>> {
	const at = new Date();
	const times = CYCLE_TIMES.map((k) => [k, cycle?.[k] ? new Date(cycle[k]).getTime() : 0] as const).filter(([, t]) => t > 0);
	const latest = times.reduce<readonly [string, number] | null>((a, b) => (!a || b[1] > a[1] ? b : a), null);
	const [r, lastEvent] = await Promise.all([
		run.catch(() => null),
		(AuditLog.findOne({ tableName: 'arm_wax_fill_runs', recordId: String(loop._id) }).sort({ changedAt: -1 }).select('action changedAt').lean() as Promise<any>).catch(() => null)
	]);
	return {
		at,
		how,
		cycle: cycle?.index ?? null,
		step: cycle?.step ?? null,
		barcode: cycle?.barcode ?? null,
		stepSince: latest ? { field: latest[0], at: new Date(latest[1]), ms: at.getTime() - latest[1] } : null,
		pendingInstruction: loop.pendingInstruction ?? null,
		driver: loop.driver ?? null,
		piDriver,
		opentronsRun: r ? { status: r.status, message: r.message, pause: r.pause, last: r.last, prev: r.prev } : loop.opentronsRunId ? { read: 'no answer in 5 s' } : null,
		lastEvent: lastEvent ? { action: lastEvent.action, at: lastEvent.changedAt, msAgo: at.getTime() - new Date(lastEvent.changedAt).getTime() } : null
	};
}

/** The loop's OT-2 run, read now (started beside the stop's cancel so it shows what was going on), or null after 5 s. */
function readRunAtStop(loop: any): Promise<RunPauseRead | null> {
	if (!loop?.opentronsRunId || loop.runFinished) return Promise.resolve(null);
	return Promise.race([
		getRobot(String(loop.robot?._id ?? '')).then((robot) => (robot ? readRunPause(robot, String(loop.opentronsRunId)) : null)),
		waitMs(5000).then(() => null)
	]).catch(() => null);
}

/** Recover: stops the arm if a play is running. Carts and runs are left as they are. */
export async function recoverArm(user: User): Promise<{ stoppedArm: boolean; torqueOn: boolean | null }> {
	await connectDB();
	const active = await playbackActive().catch(() => null);
	if (!active) return { stoppedArm: false, torqueOn: null };
	const s = await stopPlayback(user);
	return { stoppedArm: true, torqueOn: s.torqueOn };
}

export async function resetLoop(user: User, opts: { piDriver?: PiDriverAtStop } = {}): Promise<{ loop: LoopView | null; stoppedArm: boolean; torqueOn: boolean | null }> {
	await connectDB();
	const d = (await ArmWaxFillRun.findOne({ status: 'running' }).sort({ createdAt: -1 }).lean()) as any;
	let stoppedArm = false;
	let torqueOn: boolean | null = null;
	const active = await playbackActive().catch(() => null);
	if (active) {
		const s = await stopPlayback(user);
		stoppedArm = true;
		torqueOn = s.torqueOn;
	}
	if (!d) return { loop: null, stoppedArm, torqueOn };
	const loopId = String(d._id);
	const cycle = d.cycles?.[d.cycles.length - 1];
	const snapshot = await stopSnapshot(d, cycle, 'reset', opts.piDriver ?? null, readRunAtStop(d));
	const now = new Date();
	if (cycle && !['done', 'failed', 'stopped'].includes(cycle.step)) {
		await patchCycle(loopId, cycle.index, { step: 'stopped', error: 'force reset to idle', endedAt: now });
	}
	await ArmWaxFillRun.updateOne({ _id: loopId }, { $set: { status: 'stopped', stopRequested: true, error: 'force reset to idle', endedAt: now, stopSnapshot: snapshot } });
	await audit(user, 'arm_wax_fill.force_reset', 'arm_wax_fill_runs', loopId, { cycle: cycle?.index ?? null, step: cycle?.step ?? null, stoppedArm, torqueOn });
	return { loop: await getLoop(loopId), stoppedArm, torqueOn };
}

// ── STOP RUN: halt now, then everything home ─────────────────────────────

/** An OT-2 run in one of these states is over; anything else is still moving or about to. */
const OT2_RUN_TERMINAL = new Set(['succeeded', 'failed', 'stopped']);

const HALT_REASON = 'Stop run: halted by the operator';

/** The robot's current protocol run (links.current) and its status, or null when the engine holds none. */
async function currentRobotRun(robot: any): Promise<{ id: string; status: string | null } | null> {
	const res = await ot2Get(robot, '/runs');
	if (!res.ok) throw new Error(`the OT-2 did not list its runs (HTTP ${res.status})`);
	const body: any = await res.json().catch(() => ({}));
	const href = String(body?.links?.current?.href ?? '');
	const id = href ? href.split('/').pop() ?? '' : '';
	if (!id) return null;
	const run = (Array.isArray(body?.data) ? body.data : []).find((r: any) => r?.id === id);
	return { id, status: run?.status ? String(run.status) : null };
}

/** The open maintenance run's id (the scanner sweep moves the gantry in one), or null. */
async function currentMaintenanceRun(robot: any): Promise<string | null> {
	const res = await ot2Get(robot, '/maintenance_runs/current_run').catch(() => null);
	if (!res || !res.ok) return null;
	const body: any = await res.json().catch(() => ({}));
	return body?.data?.id ? String(body.data.id) : null;
}

/**
 * Stop whatever the OT-2 is doing for this line that is not the fill (which
 * goes through the wax run's own cancel): the scan's sweep (cancelled on its
 * record so the bridge daemon stops its walk and closes its maintenance run)
 * and any protocol run the engine still holds. Best effort, never throws —
 * the loop ends either way and haltHomeGantry checks the robot again.
 */
async function haltRobotWork(user: User, loopId: string, robotId: string): Promise<string[]> {
	const notes: string[] = [];
	const now = new Date();
	const sweep = await OpentronsScannerSweepRun.findOneAndUpdate(
		{ contextRef: loopId, status: { $in: ['running', 'paused'] } },
		{
			$set: { cancelRequested: true, pauseRequested: false, status: 'cancelled', completedAt: now, abortReason: HALT_REASON },
			$push: { log: { ts: now, level: 'warn', message: `Cancelled by ${user.username}: Stop run pressed on the arm wax-fill page.` } }
		},
		{ new: true }
	)
		.lean()
		.catch(() => null);
	if (sweep) {
		notes.push(`scan sweep ${String((sweep as any)._id).slice(0, 8)} cancelled`);
		if ((sweep as any).line !== 'tailnet') {
			await Ot2BridgeCommand.updateMany(
				{ kind: 'sweep', status: { $in: ['pending', 'claimed'] }, 'payload.sweepRunId': String((sweep as any)._id) },
				{ $set: { status: 'expired', error: HALT_REASON, completedAt: now } }
			).catch(() => null);
		}
	}
	const robot = await getRobot(robotId).catch(() => null);
	if (!robot) {
		notes.push('the OT-2 is not registered — nothing stopped on it');
		return notes;
	}
	try {
		const cur = await currentRobotRun(robot);
		if (cur && !(cur.status && OT2_RUN_TERMINAL.has(cur.status))) {
			const res = await ot2Post(robot, `/runs/${cur.id}/actions`, { data: { actionType: 'stop' } });
			notes.push(res.ok ? `stop sent to robot run ${cur.id.slice(0, 8)}` : `the OT-2 refused to stop run ${cur.id.slice(0, 8)} (HTTP ${res.status})`);
		}
	} catch (e) {
		notes.push(`the OT-2 could not be reached (${e instanceof Error ? e.message : String(e)})`);
	}
	return notes;
}

export interface HaltResult {
	loop: LoopView;
	/** The arm was moving and its play was stopped where it stood. */
	stoppedArm: boolean;
	torqueOn: boolean | null;
	/** What happened on the OT-2 side, for the page's log. */
	robotNotes: string[];
}

/**
 * STOP RUN. Halt everything NOW, whatever the step — unlike stopLoop, which
 * lets a fill and its withdraw finish. The arm's play is stopped where it is
 * (torque back on, so it holds); a fill in progress is cancelled through the
 * wax run's ordinary stop (the robot run is stopped, the cart goes back to
 * backed — the robot log decides if it was finished); a scan's sweep is
 * cancelled; and the loop ends stopped. The page then homes the OT-2
 * (haltHomeGantry) and only after the robot confirms it is home runs the arm's
 * Return to home — the arm never moves over the stage before the OT-2 is up.
 */
export async function haltLoop(user: User, loopId: string, opts: { piDriver?: PiDriverAtStop } = {}): Promise<HaltResult> {
	const { loop, cycle } = await runningLoop(loopId);
	// Read the OT-2 run now, beside the stop (never ahead of it): what it was doing when the operator pressed STOP RUN.
	const runAtStop = readRunAtStop(loop);
	await ArmWaxFillRun.updateOne({ _id: loopId }, { $set: { stopRequested: true } });
	let stoppedArm = false;
	let torqueOn: boolean | null = null;
	const active = await playbackActive().catch(() => null);
	if (active) {
		const s = await stopPlayback(user);
		stoppedArm = true;
		torqueOn = s.torqueOn;
	}
	const robotId = String(loop.robot?._id ?? '');
	let robotNotes: string[] = [];
	if (loop.waxRunId && !loop.runFinished) {
		// ARM-WAX-LOOP-B: the loop's ONE run, whatever step the cycle is at — the cancel
		// stops the robot run, records its end and (the robot log deciding) settles the
		// carts on it; the cart being filled goes back to backed.
		const stop = await stopRunQueue('wax', 'cancel', String(loop.waxRunId), { reason: HALT_REASON }, user).catch((e) => ({
			fail: { status: 500, error: (e as Error).message }
		}));
		robotNotes.push(
			isActionFail(stop)
				? `the wax run could not be cancelled (${stop.fail.error}) — cancel it on the Robots page`
				: `the wax run was cancelled${cycle.step === 'fill' && cycle.barcode ? ` and cart ${cycle.barcode} went back to backed` : ''}`
		);
		await ArmWaxFillRun.updateOne({ _id: loopId }, { $set: { ending: true, runFinished: true, opentronsRunFinalStatus: 'stopped' } });
	} else {
		robotNotes = await haltRobotWork(user, loopId, robotId);
	}
	const now = new Date();
	await patchCycle(loopId, cycle.index, { step: 'stopped', error: HALT_REASON, endedAt: now });
	const snapshot = await stopSnapshot(loop, cycle, 'halt', opts.piDriver ?? null, runAtStop);
	await ArmWaxFillRun.updateOne({ _id: loopId }, { $set: { status: 'stopped', error: HALT_REASON, endedAt: now, stopSnapshot: snapshot } });
	await audit(user, 'arm_wax_fill.halt', 'arm_wax_fill_runs', loopId, { cycle: cycle.index, step: cycle.step, stoppedArm, torqueOn, robotNotes, stepSince: snapshot.stepSince, opentronsRun: snapshot.opentronsRun });
	await recordPiLoopEvents({ ...(await ArmWaxFillRun.findById(loopId).select('robot startedAt endedAt opentronsRunId').lean()), _id: loopId });
	return { loop: (await getLoop(loopId))!, stoppedArm, torqueOn, robotNotes };
}

/** How long haltHomeGantry waits for the OT-2 to finish stopping before it refuses. */
const HALT_SETTLE_MS = 30_000;

/**
 * After a halt: bring the OT-2 all the way home (every axis). Waits for the
 * run it was stopping to reach a terminal state (an engine mid-stop refuses a
 * home), closes a maintenance run the sweep daemon left open, then the
 * synchronous legacy home. Refuses — the arm does not move — while the robot
 * is still stopping or cannot be reached; the page offers a retry. The
 * pipette keeps its tip.
 */
export async function haltHomeGantry(user: User, loopId: string): Promise<{ homedAt: string; waitedMs: number; notes: string[] }> {
	await connectDB();
	const d = (await ArmWaxFillRun.findById(loopId).select('status robot').lean()) as any;
	if (!d) throw new ArmWaxFillError('Loop not found.', 404);
	if (d.status === 'running') throw new ArmWaxFillError('The loop is still running — press Stop run first.', 409);
	const robotId = String(d.robot?._id ?? '');
	const robot = await getRobot(robotId).catch(() => null);
	if (!robot) throw new ArmWaxFillError('The OT-2 is not registered — it cannot be homed from here.', 409);
	const t0 = Date.now();
	const notes: string[] = [];
	let cur: { id: string; status: string | null } | null = null;
	let stopSent = false;
	for (;;) {
		try {
			cur = await currentRobotRun(robot);
		} catch (e) {
			throw new ArmWaxFillError(`The OT-2 could not be reached (${e instanceof Error ? e.message : String(e)}) — it was not homed and the arm will not move.`, 502);
		}
		if (!cur || (cur.status && OT2_RUN_TERMINAL.has(cur.status))) break;
		// A run still going (a fill whose start landed after the halt, or a stop the
		// halt could not send) is stopped here, once; then we wait for it to end.
		if (!stopSent && cur.status !== 'stop-requested' && cur.status !== 'finishing') {
			stopSent = true;
			const res = await ot2Post(robot, `/runs/${cur.id}/actions`, { data: { actionType: 'stop' } }).catch(() => null);
			notes.push(res?.ok ? `stop sent to robot run ${cur.id.slice(0, 8)} (still ${cur.status ?? 'active'} after the halt)` : `the OT-2 refused to stop run ${cur.id.slice(0, 8)}`);
		}
		if (Date.now() - t0 > HALT_SETTLE_MS) {
			throw new ArmWaxFillError(`The OT-2 run ${cur.id.slice(0, 8)} is still ${cur.status ?? 'active'} — it has not finished stopping. Wait a moment and try again; the arm will not move until the OT-2 is home.`, 409);
		}
		await new Promise((r) => setTimeout(r, 1500));
	}
	const maint = await currentMaintenanceRun(robot);
	if (maint) {
		const res = await ot2Delete(robot, `/maintenance_runs/${maint}`).catch(() => null);
		notes.push(res?.ok ? `closed maintenance run ${maint.slice(0, 8)} (the scan's)` : `maintenance run ${maint.slice(0, 8)} could not be closed`);
	}
	let res: Response;
	try {
		res = await ot2Post(robot, '/robot/home', { target: 'robot' }, { timeoutMs: 80_000 });
	} catch (e) {
		throw new ArmWaxFillError(`The OT-2 could not home (${e instanceof Error ? e.message : String(e)}) — the arm will not move.`, 502);
	}
	if (!res.ok) {
		const body: any = await res.json().catch(() => ({}));
		const detail = body?.message ?? body?.errors?.[0]?.detail ?? body?.error ?? `HTTP ${res.status}`;
		throw new ArmWaxFillError(`The OT-2 refused to home (${detail}) — the arm will not move. If a run is still active on the robot, reset it first.`, 502);
	}
	const at = new Date();
	const waitedMs = Date.now() - t0;
	await audit(user, 'arm_wax_fill.halt_gantry_home', 'arm_wax_fill_runs', loopId, { robotId, waitedMs, lastRun: cur, notes });
	afterLoopEnded(user, loopId);
	return { homedAt: at.toISOString(), waitedMs, notes };
}

/**
 * Cancel the wax run that blocks a start ("Robot already has an active wax run
 * … Finish or cancel it first.") from this page (2026-11-09) — the Robots
 * page's Cancel: the robot run is stopped, the carts the robot log shows
 * finished are recorded wax-filled and the rest go back to backed. Only with
 * no loop running (a running loop's own run ends with STOP RUN) and only the
 * run the operator was shown. A loop of this line that left the run open is
 * marked finished, as after a halt.
 */
export async function cancelBlockingRun(user: User, rawRunId: unknown): Promise<{ runId: string; warning: string | null; loop: LoopView | null }> {
	await connectDB();
	const runId = String(rawRunId ?? '').trim();
	if (!runId) throw new ArmWaxFillError('runId missing.');
	const settings = await getSettings();
	if (!settings.robotId) throw new ArmWaxFillError('Setup: pick the OT-2 the arm feeds.', 409);
	if (await activeLoop()) throw new ArmWaxFillError('A loop is running — press STOP RUN to end it and its wax run.', 409);
	const conflict = await findRobotConflict(settings.robotId);
	if (!conflict) throw new ArmWaxFillError('No run is holding this robot any more — reload the page.', 409);
	if (conflict.kind !== 'wax') throw new ArmWaxFillError('A reagent run holds this robot — finish or cancel it on the Robots page.', 409);
	if (conflict.runId !== runId) throw new ArmWaxFillError('A different wax run holds this robot now — reload the page.', 409);
	const run = (await WaxFillingRun.findById(runId).select('armWaxFill opentronsRunId').lean()) as any;
	const stop = await stopRunQueue('wax', 'cancel', runId, { reason: `Cancelled from the robot-arm wax-fill page by ${user.username}` }, user);
	if (isActionFail(stop)) throw new ArmWaxFillError(stop.fail.error, stop.fail.status);
	const warning = typeof stop.warning === 'string' && stop.warning ? stop.warning : null;
	const loopId = run?.armWaxFill?.loopId ? String(run.armWaxFill.loopId) : null;
	if (loopId) {
		await ArmWaxFillRun.updateOne(
			{ _id: loopId, status: { $ne: 'running' }, runFinished: { $ne: true } },
			{ $set: { ending: true, runFinished: true, opentronsRunFinalStatus: 'stopped' } }
		);
	}
	await audit(user, 'arm_wax_fill.blocking_run_cancel', 'wax_filling_runs', runId, { robotId: settings.robotId, status: conflict.status, loopId, warning });
	// The robot run's last commands into the Movement Log (2026-11-10), so the log shows how it ended.
	if (run?.opentronsRunId) await syncOt2Robot(settings.robotId, { runId: String(run.opentronsRunId), budgetMs: 6000 });
	if (loopId) afterLoopEnded(user, loopId);
	return { runId, warning, loop: loopId ? await getLoop(loopId) : null };
}

/** A step failed in the browser (or here): the loop stops with the reason on the cycle. */
export async function failLoop(user: User, loopId: string, step: string, error: string, extra: Record<string, unknown> = {}): Promise<LoopView> {
	await connectDB();
	const loop = (await ArmWaxFillRun.findById(loopId).lean()) as any;
	if (!loop) throw new ArmWaxFillError('Loop not found.', 404);
	if (loop.status !== 'running') return loopView(loop);
	const cycle = loop.cycles?.[loop.cycles.length - 1];
	const msg = String(error ?? 'failed').slice(0, 2000);
	if (cycle) await patchCycle(loopId, cycle.index, { step: 'failed', error: msg, endedAt: new Date(), ...extra });
	await ArmWaxFillRun.updateOne({ _id: loopId }, { $set: { status: 'failed', error: `${step}: ${msg}`, endedAt: new Date() } });
	await audit(user, 'arm_wax_fill.loop_failed', 'arm_wax_fill_runs', loopId, { cycle: cycle?.index ?? null, step, error: msg });
	await recordRunAtFail(loop);
	await recordPiLoopEvents(loop);
	// A run that ended under the loop (runEndedMidLoop) can be profiled now; one left open is profiled when it is cancelled.
	if (loop.runFinished) afterLoopEnded(user, loopId);
	return (await getLoop(loopId))!;
}

/**
 * A failed loop leaves its OT-2 run open, and nothing read the run after that
 * (2026-11-10: its commands stop in the Movement Log mid-aspirate and the loop
 * kept no robot status). Read where the run stands and log its commands so far.
 * Bounded (~10 s) and never throws.
 */
async function recordRunAtFail(loop: any): Promise<void> {
	const runId = loop?.opentronsRunId ? String(loop.opentronsRunId) : '';
	if (!runId || loop.runFinished) return;
	try {
		const robot = await getRobot(String(loop.robot?._id ?? ''));
		if (!robot) return;
		const r = await Promise.race([readRunPause(robot, runId), waitMs(6000).then(() => null)]);
		const at = { at: new Date(), status: r?.status ?? null, message: r?.message ?? null, last: r?.last ?? null, read: r ? 'ok' : 'no answer in 6 s' };
		await ArmWaxFillRun.updateOne({ _id: loop._id }, { $set: { opentronsRunAtFail: at } });
	} catch (e) {
		await ArmWaxFillRun.updateOne({ _id: loop._id }, { $set: { opentronsRunAtFail: { at: new Date(), read: `failed: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300) } } }).catch(() => undefined);
	}
	await syncOt2Robot(String(loop.robot?._id ?? ''), { runId, budgetMs: 4000 });
}

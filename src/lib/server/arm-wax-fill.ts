/**
 * Robot-arm wax fill line (/manufacturing/cart-mfg/robot-arm): the settings,
 * calibration and page loads the Run tab and the Stage page share.
 *
 * The line runs as one Step Program run (Experimental, the only mode since
 * 2026-12-10; $lib/server/step-program). The Python Protocol loop that used to
 * drive it from here (ARM-WAX-LOOP-B) is retired; its ArmWaxFillRun records
 * stay readable on the History page (loopView).
 *
 * Kept here: Setup and the animations (ArmWaxFillSettings, read by the Step
 * Program compiler), the per-OT-2 stage calibration (ArmWaxFillCalibration:
 * scan position mirrored into a one-slot OpentronsScannerPositionSet, the
 * tip-neutral cart location, dispense depth, hole offsets, stage geometry),
 * the stage protocols the Stage page puts on the robot for its Dry Fill and
 * jog run, Next Tip and Recover.
 */
import {
	connectDB,
	generateId,
	ArmWaxFillCalibration,
	ArmWaxFillSettings,
	AuditLog,
	OpentronProtocol,
	OpentronsRobot,
	OpentronsScannerPositionSet,
	TipCalibratorFixture
} from '$lib/server/db';
import crypto from 'node:crypto';
import { getRobotsHealth, type RobotHealth } from '$lib/server/opentrons/health';
import { currentProtocolEntry, recordResyncUpload } from '$lib/server/opentrons/protocol-freshness';
import { assembleProtocolUpload, getRobot, uploadAssembledProtocol } from '$lib/server/opentrons/proxy';
// The arm Pi's cable link to the robot (2026-11-06): the link chip on both pages.
import { armLinkFor } from '$lib/server/ot2-arm-link';
import { listWaxLots, setupWaxLot, type WaxLotOption } from '$lib/server/manufacturing/wax-lots';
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
import { GATES, MAX_PER_ASPIRATION_UL, gateVolumesFrom, parseGateVolumes, type GateKey, type GateVolumes } from '$lib/robot-arm/gate-volumes';
import { calibrationRtpValues } from '$lib/server/opentrons/calibration-rtps';
import { logChangesFromAudit } from '$lib/server/robot-arm-change-log';
import { AUDIT_CHANGE_ACTIONS } from '$lib/robot-arm/change-from-audit';
import { resolveLabwareForRobot } from '$lib/server/opentrons/maintenance-records';
import {
	recordRunFinishedQueue,
	startRunQueue
} from '$lib/server/opentrons/run-lifecycle-records';
import {
	getMoveSet,
	getSequence,
	listMoveSets,
	listSequences,
	playMoveSet,
	playSequence,
	playbackActive,
	stopPlayback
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

export async function saveSetup(
	user: User,
	input: {
		robotId: unknown;
		cartPosition: unknown;
		/** The Wax Lot menu's key ($lib/server/manufacturing/wax-lots); left out = the saved lot stays. */
		waxSourceLot?: unknown;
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
	// Wax Lot (back 2026-12-10, Experimental runs record it): a new choice must be a wax lot with wax left,
	// as the wax wizard's menu lists them; the Start checks the run's volume (waxLotProblem).
	let waxSourceLot = current.waxSourceLot;
	if (input.waxSourceLot !== undefined) {
		const r = await setupWaxLot(input.waxSourceLot, current.waxSourceLot);
		if ('error' in r) throw new ArmWaxFillError(r.error, r.status);
		waxSourceLot = r.lot;
	}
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
 * `robotId` changes; every other Setup value is kept.
 */
export async function switchRobot(user: User, rawRobotId: unknown): Promise<SettingsView> {
	await connectDB();
	const robotId = String(rawRobotId ?? '').trim();
	if (!robotId) throw new ArmWaxFillError('Pick the OT-2 the arm feeds.');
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
 * not there yet.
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
	const [robots, wax, reagent] = await Promise.all([
		OpentronsRobot.find({ isActive: { $ne: false } }).select('_id name').sort({ name: 1 }).lean(),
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
		// The retired Protocol loop locked this page while it ran; nothing locks it now.
		loopRunning: false,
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
	const [robots, moveSets, sequences, calibration, waxLots] = await Promise.all([
		OpentronsRobot.find({ isActive: { $ne: false } }).select('_id name').sort({ name: 1 }).lean(),
		listMoveSets().catch(() => []),
		listSequences().catch(() => []),
		getCalibration(settings.robotId),
		listWaxLots().catch((): WaxLotOption[] => [])
	]);
	// The teach aid: the p20 / wax tip of the stage fill.
	const teach: TeachAid | null = settings.robotId ? await teachAid(settings.robotId, stageTipProfile(null), calibration).catch((): TeachAid | null => null) : null;
	const robotName = (robots as any[]).find((r) => String(r._id) === settings.robotId)?.name ?? null;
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
		teach,
		/** Setup's Wax Lot menu: the wax wizard's lots with wax left. */
		waxLots
	};
}

// ── Next Tip, Recover ────────────────────────────────────────────────────

/**
 * Run tab: point the arm's OT-2 at its next fresh tip by hand (2026-11-19). The
 * rack is the stage fill's (p20). The next run starts exactly there, then
 * tracking carries on.
 */
export async function setNextTip(user: User, rawWell: unknown): Promise<{ well: string; robotName: string | null }> {
	await connectDB();
	const well = String(rawWell ?? '').trim().toUpperCase();
	const settings = await getSettings();
	if (!settings.robotId) throw new ArmWaxFillError('Setup: pick the OT-2 the arm feeds first.');
	const profile = stageTipProfile(null);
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

/** Recover: stops the arm if a play is running. Carts and runs are left as they are. */
export async function recoverArm(user: User): Promise<{ stoppedArm: boolean; torqueOn: boolean | null }> {
	await connectDB();
	const active = await playbackActive().catch(() => null);
	if (!active) return { stoppedArm: false, torqueOn: null };
	const s = await stopPlayback(user);
	return { stoppedArm: true, torqueOn: s.torqueOn };
}

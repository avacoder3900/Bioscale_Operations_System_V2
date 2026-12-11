/**
 * Robot Arm wax fill (/manufacturing/cart-mfg/robot-arm): the settings,
 * calibration and page loads the Run tab and the Stage page share.
 *
 * A fill runs as one Step Program run (Experimental, the only mode since
 * 2026-12-10; $lib/server/step-program). The Python Protocol loop that used to
 * drive it from here (ARM-WAX-LOOP-B) is retired; its ArmWaxFillRun records
 * stay readable on the History page (loopView).
 *
 * Kept here: Setup and the animations (ArmWaxFillSettings, read by the Step
 * Program compiler), the per-OT-2 stage calibration (ArmWaxFillCalibration:
 * scan position mirrored into a one-slot OpentronsScannerPositionSet, the
 * tip-neutral cart location, dispense depth, hole offsets, stage geometry),
 * Next Tip and Recover. The Stage page puts no stage .py on the robot
 * (2026-12-10): its jog run needs none and the Experimental run sends none.
 */
import {
	connectDB,
	generateId,
	AssayDefinition,
	ArmWaxFillCalibration,
	ArmWaxFillSettings,
	AuditLog,
	OpentronsRobot,
	OpentronsScannerPositionSet,
	TipCalibratorFixture
} from '$lib/server/db';
import { getRobotsHealth, type RobotHealth } from '$lib/server/opentrons/health';
import { currentProtocolEntry } from '$lib/server/opentrons/protocol-freshness';
import { resolveSet, setKeys, type RobotArmSetLike } from '$lib/server/robot-arm-set';
import { armClientFor } from '$lib/server/robot-arm-client';
import { getRobot } from '$lib/server/opentrons/proxy';
// The arm Pi's cable link to the robot (2026-11-06): the link chip on both pages.
import { armLinkFor } from '$lib/server/ot2-arm-link';
import { listWaxLots, setupWaxLot, type WaxLotOption } from '$lib/server/manufacturing/wax-lots';
import {
	assayLabel,
	listReagentAssays,
	reagentMenus,
	reagentSetupNeedsMenus,
	resolveReagentSetup,
	type FillKind,
	type ReagentChoiceOption
} from '$lib/server/manufacturing/reagent-choices';
// The reagent wizard's Fill Lot step (2026-12-10): the same choice, default, opening and Batch Note.
import {
	armFillLotChoice,
	resolveFillLotPick,
	todaysBatchNote,
	type StoredBatchNote,
	type StoredFillLotChoice
} from '$lib/server/manufacturing/fill-lot-choice';
import { nextStudioTipWell, setManualNextTip } from '$lib/server/opentrons/tip-cursor';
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
	type HoleOffsets,
	type PipetteSize,
	type StageHole,
	type StageLine
} from '$lib/robot-arm/stage-geometry';
import { CAL_Z_LIMITS } from '$lib/server/services/deck-calibration/tip-calibrator';
import { GATES, MAX_PER_ASPIRATION_UL, gateVolumesFrom, parseGateVolumes, type GateKey, type GateVolumes } from '$lib/robot-arm/gate-volumes';
import { logChangesFromAudit } from '$lib/server/robot-arm-change-log';
import { floorAudit, onFloor } from '$lib/server/floor/api-write';
import { createRecord, saveRecord, updateRecord } from '$lib/server/floor/record-writes';
import { AUDIT_CHANGE_ACTIONS } from '$lib/robot-arm/change-from-audit';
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
	// The floor (Floor Write API, 2026-12-11): logs.appendAudit, queued while offline.
	if (onFloor()) await floorAudit({ tableName, recordId, action, details: { ...newData, userId: user._id } });
	else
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
async function resolveAnimation(raw: unknown, what: string, set?: RobotArmSetLike | null): Promise<AnimationRef> {
	const s = String(raw ?? '').trim();
	const i = s.indexOf(':');
	const kind = s.slice(0, i);
	const id = s.slice(i + 1);
	if ((kind !== 'move_set' && kind !== 'sequence') || !id) throw new ArmWaxFillError(`Pick a ${what} animation.`);
	// Only the Set's own animations (Step 6): another arm's steps would move this one elsewhere.
	const rec = kind === 'move_set' ? await getMoveSet(id, set) : await getSequence(id, set);
	if (!rec) throw new ArmWaxFillError(`The ${what} animation no longer exists — reload the page.`, 404);
	if (rec.archived) throw new ArmWaxFillError(`"${rec.name}" is archived — restore it in Animate or pick another ${what} animation.`);
	return { kind, id, name: rec.name };
}

// ── settings ─────────────────────────────────────────────────────────────

export interface SettingsView {
	robotId: string | null;
	cartPosition: number;
	waxSourceLot: string | null;
	/** Setup's Fill (2026-12-10): 'wax' (default) or 'reagent'. */
	fillKind: FillKind;
	/** Reagent only: the assay (AssayDefinition._id); null on a Research Run. */
	assayTypeId: string | null;
	/** Reagent only: a Research Run needs no assay. */
	isResearch: boolean;
	/**
	 * Reagent only, the Fill Lot step (2026-12-10, the reagent wizard's): the day of the choice and
	 * the fill lot opened or joined at pick time with its reagent lot ('' reagentLotId = non-calibrated).
	 */
	fillLotDay: string | null;
	fillLotId: string | null;
	fillLotNumber: string | null;
	reagentLotId: string | null;
	reagentLotNumber: string | null;
	/** Reagent only: the Batch Note; used on the day it was saved. */
	batchNote: StoredBatchNote | null;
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
		fillKind: d?.fillKind === 'reagent' ? 'reagent' : 'wax',
		assayTypeId: d?.assayTypeId ? String(d.assayTypeId) : null,
		isResearch: d?.isResearch === true,
		fillLotDay: d?.fillLotDay ? String(d.fillLotDay) : null,
		fillLotId: d?.fillLotId ? String(d.fillLotId) : null,
		fillLotNumber: d?.fillLotNumber ? String(d.fillLotNumber) : null,
		reagentLotId: d?.reagentLotId ? String(d.reagentLotId) : null,
		reagentLotNumber: d?.reagentLotNumber ? String(d.reagentLotNumber) : null,
		batchNote: d?.batchNote?.body
			? {
					noteId: String(d.batchNote.noteId ?? ''),
					body: String(d.batchNote.body),
					author: { _id: String(d.batchNote.author?._id ?? ''), username: String(d.batchNote.author?.username ?? '') },
					savedAt: new Date(d.batchNote.savedAt).toISOString()
				}
			: null,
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

/**
 * The Setup of one Robot Arm Set (Step 3, 2026-12-10): each Set has its own
 * arm_wax_fill_settings document. Set 1 keeps `_id: 'default'`; Set N's is
 * keyed by its _id. `set` left out = the default Set; null (no Set row) = 'default'.
 */
async function setupDoc(set?: RobotArmSetLike | null): Promise<{ set: RobotArmSetLike | null; id: string }> {
	const s = await resolveSet(set);
	return { set: s, id: setKeys(s).settingsId };
}

/** A Set's Setup before its first Save has no robot: the Set's own Opentron stands in. */
function viewFor(d: unknown, set: RobotArmSetLike | null): SettingsView {
	const v = settingsView(d);
	if (!v.robotId && set?.opentron?.robotId) v.robotId = set.opentron.robotId;
	return v;
}

export async function getSettings(set?: RobotArmSetLike | null): Promise<SettingsView> {
	await connectDB();
	const { set: s, id } = await setupDoc(set);
	return viewFor(await ArmWaxFillSettings.findById(id).lean(), s);
}

export async function saveSetup(
	user: User,
	input: {
		robotId: unknown;
		cartPosition: unknown;
		/** The Wax Lot menu's key ($lib/server/manufacturing/wax-lots); left out = the saved lot stays. */
		waxSourceLot?: unknown;
		/** Setup's Fill, Assay, Research Run and reagent lot (2026-12-10); each left out = the saved value stays. */
		fillKind?: unknown;
		assayTypeId?: unknown;
		isResearch?: boolean;
		/** The Fill Lot step's reagent lot select: '' (no fill lot), 'non-calibrated' or a reagent lot id. */
		reagentLotId?: unknown;
		channels?: Record<ChannelKey, boolean>;
		/** Setup's four volume boxes; left out = the saved volumes stay. */
		gateVolumes?: Partial<Record<GateKey, unknown>>;
		chainGrab?: boolean;
		useArmLink?: boolean;
		scanPresenceOnly?: boolean;
		/** Left out = the saved value stays. */
		skipTipCalError?: boolean;
		armPiDrives?: boolean;
	},
	set?: RobotArmSetLike | null
): Promise<SettingsView> {
	await connectDB();
	const { set: s, id: settingsId } = await setupDoc(set);
	// The robot is the Set's Opentron (or, with no Set row, the Run card's menu); Setup keeps the current one.
	const current = viewFor(await ArmWaxFillSettings.findById(settingsId).lean(), s);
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
	// Fill, Assay, Research Run (2026-12-10): a new Assay must be on the reagent wizard's list.
	const reagentInput = { fillKind: input.fillKind, assayTypeId: input.assayTypeId, isResearch: input.isResearch };
	const menus = reagentSetupNeedsMenus(reagentInput, current) ? { assays: await listReagentAssays() } : { assays: [] };
	const reagent = resolveReagentSetup(reagentInput, current, menus);
	if ('error' in reagent) throw new ArmWaxFillError(reagent.error, reagent.status);
	const { fillKind, assayTypeId, isResearch } = reagent.setup;
	// The Fill Lot step (the wizard's selectFillLot, at pick time): a reagent lot opens or joins today's fill lot.
	const pick = await resolveFillLotPick(input.reagentLotId, current, {
		assayTypeId,
		isResearch,
		assayChanged: assayTypeId !== current.assayTypeId,
		actor: user.username ?? String(user._id)
	});
	if ('error' in pick) throw new ArmWaxFillError(pick.error);
	const lot: StoredFillLotChoice = pick.choice;
	const before = viewFor(await ArmWaxFillSettings.findById(settingsId).lean(), s);
	// The Change Log prints names, not ids: looked up only for an Assay that changed.
	const assayName = async (id: string | null) => (id ? ((await AssayDefinition.findById(id, { _id: 1, name: 1, skuCode: 1 }).lean().catch(() => null)) as any) : null);
	const names = {
		assay: assayTypeId === before.assayTypeId ? null : await assayName(assayTypeId),
		assayBefore: assayTypeId === before.assayTypeId ? null : await assayName(before.assayTypeId)
	};
	const assayShow = (id: string | null, doc: any) => (id ? (doc ? assayLabel(doc) : id) : null);
	// The reagent lot as the select names it, and the fill lot number.
	const reagentLotShow = (c: Pick<StoredFillLotChoice, 'fillLotId' | 'reagentLotNumber'>) => (c.fillLotId ? c.reagentLotNumber || null : null);
	await saveRecord('settings.saveWaxFillSettings', ArmWaxFillSettings, settingsId, {
		set: {
			robotId, cartPosition, waxSourceLot, fillKind, assayTypeId, isResearch,
			fillLotDay: lot.fillLotDay, fillLotId: lot.fillLotId, fillLotNumber: lot.fillLotNumber, reagentLotId: lot.reagentLotId, reagentLotNumber: lot.reagentLotNumber,
			channels, gateVolumes, chainGrab, useArmLink, scanPresenceOnly: presenceOnly, skipTipCalError, armPiDrives, updatedBy: opRef(user)
		}
	});
	await audit(user, 'arm_wax_fill.setup', 'arm_wax_fill_settings', settingsId, {
		robotId,
		robotName: robot.name,
		cartPosition,
		waxSourceLot,
		fillKind,
		assayTypeId,
		assay: assayShow(assayTypeId, names.assay),
		isResearch,
		fillLotDay: lot.fillLotDay,
		fillLotId: lot.fillLotId,
		fillLot: lot.fillLotNumber,
		reagentLotId: lot.reagentLotId,
		reagentLot: reagentLotShow(lot),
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
			fillKind: before.fillKind,
			assayTypeId: before.assayTypeId,
			assay: assayTypeId === before.assayTypeId ? assayShow(assayTypeId, names.assay) : assayShow(before.assayTypeId, names.assayBefore),
			isResearch: before.isResearch,
			fillLotDay: before.fillLotDay,
			fillLotId: before.fillLotId,
			fillLot: before.fillLotNumber,
			reagentLotId: before.reagentLotId,
			reagentLot: reagentLotShow(before),
			channels: before.channels,
			gateVolumes: before.gateVolumes,
			chainGrab: before.chainGrab,
			useArmLink: before.useArmLink,
			scanPresenceOnly: before.scanPresenceOnly,
			skipTipCalError: before.skipTipCalError,
			armPiDrives: before.armPiDrives
		}
	});
	return viewFor(await ArmWaxFillSettings.findById(settingsId).lean(), s);
}

/**
 * Setup's Batch Note (the reagent wizard's, 2026-12-10): stored with the Setup and written on each
 * cart an arm reagent run fills on the day it was saved (at the run's end, the wizard's pull-then-push).
 * Re-saving overwrites it. The caller applies it to the carts of a run going now.
 */
export async function saveBatchNote(user: User, rawBody: unknown, set?: RobotArmSetLike | null): Promise<{ note: StoredBatchNote; settings: SettingsView }> {
	await connectDB();
	const body = String(rawBody ?? '').trim();
	if (!body) throw new ArmWaxFillError('Note body is empty');
	const { set: s, id: settingsId } = await setupDoc(set);
	const savedAt = new Date();
	const note: StoredBatchNote = { noteId: generateId(), body, author: opRef(user), savedAt: savedAt.toISOString() };
	await saveRecord('settings.saveWaxFillSettings', ArmWaxFillSettings, settingsId, { set: { batchNote: { ...note, savedAt }, updatedBy: opRef(user) } });
	await audit(user, 'arm_wax_fill.batch_note', 'arm_wax_fill_settings', settingsId, { noteId: note.noteId, body });
	return { note, settings: viewFor(await ArmWaxFillSettings.findById(settingsId).lean(), s) };
}

/**
 * Switch the OT-2 the arm feeds (the Run tab's robot menu, 2026-11-05). Only
 * `robotId` changes; every other Setup value is kept. Since Robot Arm Sets
 * (2026-12-10) the menu picks a Set instead; this stays for a database with
 * no Set row, where it writes the 'default' Setup as before.
 */
export async function switchRobot(user: User, rawRobotId: unknown): Promise<SettingsView> {
	await connectDB();
	const robotId = String(rawRobotId ?? '').trim();
	if (!robotId) throw new ArmWaxFillError('Pick the OT-2 the arm feeds.');
	const robot = (await OpentronsRobot.findById(robotId).select('_id name isActive').lean()) as any;
	if (!robot || robot.isActive === false) throw new ArmWaxFillError('That robot is not active.', 404);
	const before = settingsView(await ArmWaxFillSettings.findById('default').lean());
	if (before.robotId === robotId) return before;
	await saveRecord('settings.saveWaxFillSettings', ArmWaxFillSettings, 'default', { set: { robotId, updatedBy: opRef(user) } });
	await audit(user, 'arm_wax_fill.switch_robot', 'arm_wax_fill_settings', 'default', {
		robotId,
		robotName: robot.name,
		before: { robotId: before.robotId }
	});
	return settingsView(await ArmWaxFillSettings.findById('default').lean());
}

/** Only called after the operator explicitly chose to change them. */
export async function saveAnimations(user: User, input: { grab: unknown; withdraw: unknown; fail: unknown }, set?: RobotArmSetLike | null): Promise<SettingsView> {
	await connectDB();
	const { set: s, id: settingsId } = await setupDoc(set);
	const grab = await resolveAnimation(input.grab, 'grab', s);
	const withdraw = await resolveAnimation(input.withdraw, 'withdraw', s);
	// The fail animation may be any animation, the withdraw one included.
	const failAnim = await resolveAnimation(input.fail, 'fail', s);
	const before = viewFor(await ArmWaxFillSettings.findById(settingsId).lean(), s);
	const now = new Date();
	await saveRecord('settings.saveWaxFillSettings', ArmWaxFillSettings, settingsId, {
		set: { grabAnimation: grab, withdrawAnimation: withdraw, failAnimation: failAnim, animationsChangedAt: now, animationsChangedBy: opRef(user), updatedBy: opRef(user) }
	});
	await audit(user, 'arm_wax_fill.animations', 'arm_wax_fill_settings', settingsId, {
		grab,
		withdraw,
		fail: failAnim,
		before: { grab: before.grabAnimation, withdraw: before.withdrawAnimation, fail: before.failAnimation }
	});
	return viewFor(await ArmWaxFillSettings.findById(settingsId).lean(), s);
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
		// Each line's own teach pipette: the reagent block's for reagent (null on a teach saved before 2026-12-10).
		pipetteMount: ld?.pipetteMount === 'right' ? 'right' : 'left',
		pipetteName: ld?.pipetteName ?? null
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
		await createRecord('settings.createScannerPositionSet', OpentronsScannerPositionSet, {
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
	await updateRecord('settings.updateScannerPositionSet', OpentronsScannerPositionSet, String(set._id), {
		set: { positions: [slot], positionCount: 1, pipetteMount: mount, pipetteName: pipetteName ?? undefined, updatedBy: opRef(user) }
	});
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
	await saveRecord('settings.saveWaxFillCalibration', ArmWaxFillCalibration, robotId, {
		set: {
			scanPosition: { ...p, taughtAt: now, taughtBy: opRef(user), ...(testScanBarcode ? { testScanBarcode, testScannedAt: now } : {}) },
			scanPositionSetId: setId,
			pipetteMount: mount,
			pipetteName,
			updatedBy: opRef(user)
		}
	});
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
	const prevLine = lineDoc(prev, line);
	const mount = mountOf(input, prevLine?.pipetteMount ?? 'left');
	const pipetteName = String(input.pipetteName ?? '').trim() || prevLine?.pipetteName || null;
	const tipWell = String(input.tipWell ?? '').trim().toUpperCase() || null;
	const now = new Date();
	// The pipette each line's cart location was last taught with, on that line (pipetteName / reagent.pipetteName):
	// the teach aid reads it, and a Step Program start refuses a teach made with the other fill's pipette.
	await saveRecord('settings.saveWaxFillCalibration', ArmWaxFillCalibration, robotId, {
		set: {
			[linePath(line, 'cartLocation')]: { ...p, live, tipAdjust: { x: ax, y: ay }, tipWell, taughtAt: now, taughtBy: opRef(user) },
			[linePath(line, 'pipetteMount')]: mount,
			[linePath(line, 'pipetteName')]: pipetteName,
			updatedBy: opRef(user)
		}
	});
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
	await saveRecord('settings.saveWaxFillCalibration', ArmWaxFillCalibration, robotId, { set: { [linePath(line, 'dispenseDepth')]: { mm, liveZ, taughtAt: now, taughtBy: opRef(user) }, updatedBy: opRef(user) } });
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
	// The floor (Floor Write API, 2026-12-11): the same $set and $push in one settings.saveWaxFillCalibration call.
	if (onFloor()) await saveRecord('settings.saveWaxFillCalibration', ArmWaxFillCalibration, robotId, { set: $set, push: { [linePath(line, 'edits')]: { each: history, slice: -200 } } });
	else await ArmWaxFillCalibration.updateOne({ _id: robotId }, { $set, $push: { [linePath(line, 'edits')]: { $each: history, $slice: -200 } } });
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
	const fixtureSet = { position: { x, y, z }, [spec.zCalKey]: probeZ, maxTipAdjust, capturedBy: opRef(user), capturedAt: now, deckLoadName: null };
	if (onFloor()) {
		// Floor Write API (2026-12-11): one record by id, so the row found above is updated, or a new one created.
		if (prev) await updateRecord('settings.updateTipCalibratorFixture', TipCalibratorFixture, String(prev._id), { set: fixtureSet });
		else await createRecord('settings.createTipCalibratorFixture', TipCalibratorFixture, { _id: generateId(), robotId, deckKey: null, [other.zCalKey]: other.defaultZ, ...fixtureSet });
	} else
		await TipCalibratorFixture.updateOne(
			{ robotId, deckKey: null },
			{
				$set: fixtureSet,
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
	// The floor (Floor Write API, 2026-12-11) leaves the retired stageJumpHeightMm alone: nothing reads it, and no permission unsets.
	if (onFloor()) await saveRecord('settings.saveWaxFillCalibration', ArmWaxFillCalibration, robotId, { set: { stageRotationDeg: rotationDeg, updatedBy: opRef(user) } });
	else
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
	/** Its aspirate_remainder default, µL (the Robot Arm sends none, so this is what runs); null when it declares none. */
	aspirateRemainder: number | null;
	/** The protocol serves a whole loop in one run (declares cartridges + arm_scan_x/y/z — ARM-WAX-LOOP-B §5.3). */
	declaresLoop: boolean;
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

/** The robot's wax-filling entry, read for Setup's gate check (its aspirate_remainder). */
async function protocolFor(robotId: string | null): Promise<ProtocolView | null> {
	if (!robotId) return null;
	const entry = await currentProtocolEntry(robotId, 'wax-filling');
	if (!entry) return null;
	const declared = new Set(((entry.parametersSchema ?? []) as any[]).map((p) => p?.variableName));
	const remainderDefault = ((entry.parametersSchema ?? []) as any[]).find((p) => p?.variableName === 'aspirate_remainder')?.default;
	const remainder = remainderDefault === null || remainderDefault === undefined ? NaN : Number(remainderDefault);
	const protocolName = entry.protocolName ?? 'wax-filling';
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
}

/** The Stage Calibration Studio teaches with the stage fill's tip: the p20 / wax tip. */
export function stageTipProfile(_protocol: ProtocolView | null): TipProfile {
	return 'wax';
}

/** The Stage calibration tab's checklist: what is taught on this OT-2. */
export function stageChecklist(calibration: CalibrationView | null, line: StageLine = 'wax'): { key: string; label: string; ok: boolean; detail: string }[] {
	const cl = calibration?.cartLocation ?? null;
	const dd = calibration?.dispenseDepth ?? null;
	if (line === 'reagent') {
		return [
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

/** One fill's half of the Stage page: what is taught, the tip. */
export interface StageLineView {
	line: StageLine;
	calibration: CalibrationView | null;
	teach: TeachAid | null;
	checklist: { key: string; label: string; ok: boolean; detail: string }[];
}

async function stageLineView(robotId: string | null, line: StageLine): Promise<StageLineView> {
	if (!robotId) {
		return { line, calibration: null, teach: null, checklist: stageChecklist(null, line) };
	}
	const calibration = await getCalibration(robotId, line);
	const teach = await teachAid(robotId, line === 'reagent' ? 'reagent' : 'wax', calibration).catch((): TeachAid | null => null);
	return { line, calibration, teach, checklist: stageChecklist(calibration, line) };
}

/**
 * Everything the Stage calibration tab shows for the OT-2 the arm feeds. Both
 * fills come down at once: the page holds no Pipette Size until the operator
 * picks one (every visit), then shows that fill's half.
 */
export async function loadStageCalibration(set?: RobotArmSetLike | null) {
	await connectDB();
	const settings = await getSettings(set);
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
		// Setup's wax per gate: Fill Motion holds each hole for the run's dispense time.
		gateVolumes: settings.gateVolumes,
		lines: { wax, reagent } as Record<StageLine, StageLineView>
	};
}

async function teachAid(robotId: string, profile: TipProfile, calibration: CalibrationView | null): Promise<TeachAid> {
	const spec = TIP_PROFILE[profile];
	const [cal, tip] = await Promise.all([resolveCalibratorPoint(robotId, profile, {}), nextStudioTipWell(robotId, profile)]);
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
		}
	};
}

export async function loadArmWaxFill(set?: RobotArmSetLike | null) {
	await connectDB();
	const settings = await getSettings(set);
	const [robots, moveSets, sequences, calibration, waxLots, reagent] = await Promise.all([
		OpentronsRobot.find({ isActive: { $ne: false } }).select('_id name').sort({ name: 1 }).lean(),
		// The Set's own animations (Step 6); left out = every one, as before.
		listMoveSets(set).catch(() => []),
		listSequences(set).catch(() => []),
		getCalibration(settings.robotId),
		listWaxLots().catch((): WaxLotOption[] => []),
		reagentMenus(settings).catch((): { assays: ReagentChoiceOption[] } => ({ assays: [] }))
	]);
	// The Fill Lot step (Fill = Reagent): the reagent wizard's lists, default and the choice in effect.
	const fillLot = await armFillLotChoice(settings).catch((err) => {
		console.error('[arm-wax-fill] fill lot choice', err);
		return { reagentLots: [] as any[], fillLots: [] as any[], defaultReagentLotId: '', reagentLotChoice: '' };
	});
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
		waxLots,
		/** Setup's Assay menu (Fill = Reagent): the reagent wizard's list, the saved choice kept on. */
		reagentAssays: reagent.assays,
		/** The Fill Lot step: active reagent lots, today's open fill lots, today's default, the choice in effect. */
		reagentLots: fillLot.reagentLots,
		fillLots: fillLot.fillLots,
		defaultReagentLotId: fillLot.defaultReagentLotId,
		reagentLotChoice: fillLot.reagentLotChoice,
		/** The Batch Note saved today ('' when none). */
		batchNote: todaysBatchNote(settings.batchNote)?.body ?? ''
	};
}

// ── Next Tip, Recover ────────────────────────────────────────────────────

/**
 * Run tab: point the arm's OT-2 at its next fresh tip by hand (2026-11-19). The
 * rack is the stage fill's (p20). The next run starts exactly there, then
 * tracking carries on.
 */
export async function setNextTip(user: User, rawWell: unknown, set?: RobotArmSetLike | null): Promise<{ well: string; robotName: string | null }> {
	await connectDB();
	const well = String(rawWell ?? '').trim().toUpperCase();
	const settings = await getSettings(set);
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
export async function recoverArm(user: User, set?: RobotArmSetLike | null): Promise<{ stoppedArm: boolean; torqueOn: boolean | null }> {
	await connectDB();
	// The Set's own arm (left out: the default Set's).
	const arm = armClientFor(set);
	const active = await playbackActive(null, arm).catch(() => null);
	if (!active) return { stoppedArm: false, torqueOn: null };
	const s = await stopPlayback(user, arm);
	return { stoppedArm: true, torqueOn: s.torqueOn };
}

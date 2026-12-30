/**
 * Step Program service — the BIMS side of the experimental Robot Arm Mode
 * (STEP-PROGRAM-1, docs/prds/STEP-PROGRAM-1-EXPERIMENTAL-ARM-MODE.md §9).
 *
 * CONTRACT FILE. The signatures and view types below are what the routes
 * (UI builder) call and what the server builder implements. Keep them; add
 * private helpers in sibling files. Every function that changes something
 * takes the acting user, checks nothing about permissions (routes do that with
 * requirePermission) and writes an AuditLog row (tableName step_programs /
 * step_program_runs / arm_wax_fill_settings, action 'step_program.*').
 *
 * Errors meant for the operator are thrown as StepProgramError(status, message)
 * with a short plain message; routes turn them into fail(status, {error}).
 */
import { type CheckResult, type CompileOptions, type RunnerControlAction, type RunnerEvent, type StepProgram } from '$lib/step-program/types';
import { CART_CHECK_MAX_AGE_DEFAULT_S, CART_CHECK_MAX_AGE_MAX_S, CART_CHECK_MAX_AGE_MIN_S, type CartSnapshot } from '$lib/step-program/cart-check';
import {
	LOOKAHEAD_DEFAULT,
	TOUCH_TIP_RADIUS,
	TOUCH_TIP_RADIUS_MAX,
	TOUCH_TIP_RADIUS_MIN,
	TOUCH_TIP_SPEED_MAX_MM_S,
	TOUCH_TIP_SPEED_MIN_MM_S,
	TOUCH_TIP_SPEED_MM_S
} from '$lib/step-program/compile/constants';
import {
	connectDB,
	generateId,
	ArmWaxFillSettings,
	ReagentBatchRecord,
	StepProgram as StepProgramModel,
	StepProgramRun,
	WaxFillingRun
} from '$lib/server/db';
import { getSettings } from '$lib/server/arm-wax-fill';
import { setForRobot, setKeysFor, type RobotArmSetLike } from '$lib/server/robot-arm-set';
import { getRobot } from '$lib/server/opentrons/proxy';
import { findRobotConflict } from '$lib/server/manufacturing/resource-locks';
import { waxLotProblem } from '$lib/server/manufacturing/wax-lots';
import { nextStudioTipWell, profileForTiprack } from '$lib/server/opentrons/tip-cursor';
import { ArmMotionBusy, releaseArmMotion } from '$lib/server/robot-arm-motion';
import { ROBOT_CONTROL_STATUS, robotControlRefusal } from '$lib/server/robot-control';
import { ACTIVE_STATUSES, audit, iso, isTerminal, opRef, stampOf } from './common';
import { compileWithoutSaving } from './preview';
import { robotSlot, runnerDeviceIdForRobot } from './devices';
import { RUNNER_SILENT_MS, endRunInBims, endRunWith, ensureFinalized, leaseOwner, reapStaleQueued, runView, runnerState } from './runs';
// Floor Write API Wave 2 (2026-12-11): Start, Control and Recover write through a RunWriter (cloud: as before).
import { cloudRunWriter, type RunWriter } from './run-writer';
import * as runner from './runner';
import { reagentStartRecord } from './reagent-effects';
import { batchNoteEntryFrom, todaysBatchNote } from '$lib/server/manufacturing/fill-lot-choice';
// LOCAL-FIRST-1-C Phase 3: a run the floor server holds (run.floorHeld) is controlled on the floor.
import { HELD_BY_THE_FLOOR, floorHeldControl } from '$lib/server/floor/cloud-leases';
import { saveRecord } from '$lib/server/floor/record-writes';

// Its own module since wave 3 (errors.ts), so http.ts need not load this file; re-exported for every caller.
import { StepProgramError } from './errors';
export { StepProgramError, isStepProgramError } from './errors';

type User = { _id: string; username: string };

export type { CompileOptions } from '$lib/step-program/types';

export interface StepProgramSummary {
	_id: string;
	name: string;
	robot: { _id: string; name: string };
	/** 'dry' only on records from before real fills only (2026-12-07); 'reagent' since 2026-12-10. */
	fluid: 'wax' | 'reagent' | 'dry';
	carts: number;
	checkOk: boolean;
	errorCount: number;
	warningCount: number;
	archived: boolean;
	createdAt: string;
	updatedAt: string;
	createdBy: string;
}

export interface StepProgramDetail extends StepProgramSummary {
	program: StepProgram;
	check: CheckResult;
	options: CompileOptions;
	/** sha256 hex of programJson — what the runner verifies. */
	stamp: string;
}

export type StepRunStatus = 'queued' | 'preflight' | 'running' | 'paused' | 'stopping' | 'completed' | 'stopped' | 'failed';

export interface StepRunView {
	_id: string;
	programId: string;
	programName: string;
	robot: { _id: string; name: string };
	status: StepRunStatus;
	/** 'dry' only on records from before real fills only (2026-12-07); 'reagent' since 2026-12-10. */
	fluid: 'wax' | 'reagent' | 'dry';
	carts: number;
	/** Per cart: barcode, decision, outcome. */
	cartOutcomes: {
		cart: number;
		barcode: string | null;
		decision: 'fill' | 'skip' | null;
		outcome: 'filled' | 'skipped' | null;
		/** Cart Check Pre-fetched (§14.22): decided on the Pi; present only then. */
		decidedOnPi?: boolean;
		/** Cart Check Pre-fetched: BIMS's live re-check disagreed with the Pi (what BIMS would have answered). */
		checkDisagrees?: { decision: 'fill' | 'skip'; reason: string | null };
	}[];
	/** Cart Check Pre-fetched: how many Pi decisions the live re-check disagreed with (absent on Live runs). */
	checkDisagreements?: number;
	/** The step each track is on now (from the newest step_start). */
	current: { ot2: { stepId: string; label: string } | null; arm: { stepId: string; label: string } | null };
	/** Last control the operator sent, and whether the runner has acknowledged it. */
	control: { seq: number; action: RunnerControlAction; acked: boolean } | null;
	lastEventAt: string | null;
	eventCount: number;
	links: { arm: boolean | null; bims: boolean | null };
	error: string | null;
	/** Why the run is paused, while it is ("No Tip Detected"); null otherwise. */
	pauseReason: string | null;
	startedBy: string;
	startedAt: string;
	endedAt: string | null;
	waxRunId: string | null;
	/** A reagent run's ReagentBatchRecord (2026-12-10); null (or absent, a floor helper's view) on wax runs. */
	reagentRunId?: string | null;
	/** Setup's Wax Lot when the run started (the wax run's waxSourceLot). */
	waxSourceLot: string | null;
}

// ── Operator side (routes under /manufacturing/cart-mfg/robot-arm) ──────────

const PROGRAMS = 'step_programs';
const RUNS = 'step_program_runs';
type Doc = Record<string, any>;

function summaryOf(d: Doc): StepProgramSummary {
	const check = (d.check ?? {}) as Partial<CheckResult>;
	return {
		_id: String(d._id),
		name: String(d.name ?? ''),
		robot: { _id: String(d.robot?._id ?? ''), name: String(d.robot?.name ?? '') },
		fluid: d.fluid === 'dry' ? 'dry' : d.fluid === 'reagent' ? 'reagent' : 'wax',
		carts: Number(d.carts) || 0,
		checkOk: check.ok === true,
		errorCount: Array.isArray(check.errors) ? check.errors.length : 0,
		warningCount: Array.isArray(check.warnings) ? check.warnings.length : 0,
		archived: d.archived === true,
		createdAt: iso(d.createdAt) ?? '',
		updatedAt: iso(d.updatedAt) ?? '',
		createdBy: String(d.createdBy?.username ?? '')
	};
}

function detailOf(d: Doc): StepProgramDetail {
	return {
		...summaryOf(d),
		program: JSON.parse(String(d.programJson)) as StepProgram,
		check: JSON.parse(JSON.stringify(d.check ?? {})) as CheckResult,
		options: JSON.parse(JSON.stringify(d.options ?? {})) as CompileOptions,
		stamp: String(d.stamp)
	};
}

const DELAY_KEY_RE = /^[A-Za-z][A-Za-z0-9]{0,39}$/;

/** Touch Tip Speed (mm/s, 1–80, default 60) and Radius (fraction of the well radius, 0.1–1, default 1); blank = default. */
function cleanTouchTip(rawSpeed: unknown, rawRadius: unknown): { touchTipSpeed: number; touchTipRadius: number } {
	const touchTipSpeed = rawSpeed == null || rawSpeed === '' ? TOUCH_TIP_SPEED_MM_S : Number(rawSpeed);
	if (!Number.isFinite(touchTipSpeed) || touchTipSpeed < TOUCH_TIP_SPEED_MIN_MM_S || touchTipSpeed > TOUCH_TIP_SPEED_MAX_MM_S) {
		throw new StepProgramError(400, `Touch Tip Speed Must Be ${TOUCH_TIP_SPEED_MIN_MM_S} To ${TOUCH_TIP_SPEED_MAX_MM_S} mm/s`);
	}
	const touchTipRadius = rawRadius == null || rawRadius === '' ? TOUCH_TIP_RADIUS : Number(rawRadius);
	if (!Number.isFinite(touchTipRadius) || touchTipRadius < TOUCH_TIP_RADIUS_MIN || touchTipRadius > TOUCH_TIP_RADIUS_MAX) {
		throw new StepProgramError(400, `Touch Tip Radius Must Be ${TOUCH_TIP_RADIUS_MIN} To ${TOUCH_TIP_RADIUS_MAX}`);
	}
	return { touchTipSpeed, touchTipRadius };
}

/** Untrusted form options → CompileOptions, or a StepProgramError(400). */
export function cleanCompileOptions(raw: unknown): CompileOptions {
	const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
	const bad = (msg: string): never => {
		throw new StepProgramError(400, msg);
	};
	const carts = Number(o.carts);
	if (!Number.isInteger(carts) || carts < 1 || carts > 24) bad('Carts Must Be 1 To 24');
	// Real runs only (Alejandro, 2026-12-07): a dry run is the wax moved out of the way, same steps.
	// Reagent (2026-12-10): Reagent_Filling_GEN7_ArmStage.py as a Step Program.
	const fluid = o.fluid === 'reagent' ? ('reagent' as const) : o.fluid === 'wax' || o.fluid == null || o.fluid === '' ? ('wax' as const) : bad('Only Real Wax Or Reagent Runs');
	const liftMode: 'home' | 'safeHeight' =
		o.liftMode === 'safeHeight' ? 'safeHeight' : o.liftMode === 'home' || o.liftMode == null ? 'home' : bad('Unknown Lift Mode');
	let safeTravelZ: number | undefined;
	if (liftMode === 'safeHeight') {
		safeTravelZ = Number(o.safeTravelZ);
		if (o.safeTravelZ === '' || o.safeTravelZ == null || !Number.isFinite(safeTravelZ)) bad('Safe Travel Z Required');
	}
	const bool = (v: unknown, dflt: boolean, what: string): boolean =>
		v == null ? dflt : typeof v === 'boolean' ? v : v === 'true' ? true : v === 'false' ? false : bad(`${what} Must Be True Or False`);
	const scanSource: 'ot2-scanner' | 'arm-chute' =
		o.scanSource === 'arm-chute' ? 'arm-chute' : o.scanSource === 'ot2-scanner' || o.scanSource == null ? 'ot2-scanner' : bad('Unknown Scan Source');
	const lookahead = o.lookahead == null || o.lookahead === '' ? LOOKAHEAD_DEFAULT : Number(o.lookahead);
	if (!Number.isInteger(lookahead) || lookahead < 1 || lookahead > 8) bad('Lookahead Must Be 1 To 8');
	let delays: Record<string, number> | undefined;
	if (o.delays != null) {
		if (typeof o.delays !== 'object' || Array.isArray(o.delays)) bad('Delays Must Be Seconds By Key');
		delays = {};
		for (const [k, v] of Object.entries(o.delays as Record<string, unknown>)) {
			if (v === '' || v == null) continue;
			const n = Number(v);
			if (!DELAY_KEY_RE.test(k) || !Number.isFinite(n) || n < 0 || n > 600) bad(`Delay ${k} Must Be 0 To 600 s`);
			delays[k] = n;
		}
		if (!Object.keys(delays).length) delays = undefined;
	}
	// §14.22 Cart Check: Live (the default) adds nothing, so a Live program's options are exactly as before.
	const cartCheck: 'live' | 'prefetched' =
		o.cartCheck === 'prefetched' ? 'prefetched' : o.cartCheck === 'live' || o.cartCheck == null || o.cartCheck === '' ? 'live' : bad('Cart Check Must Be Live Or Pre-fetched');
	let cartCheckMaxAgeS: number | undefined;
	if (cartCheck === 'prefetched') {
		cartCheckMaxAgeS = o.cartCheckMaxAgeS == null || o.cartCheckMaxAgeS === '' ? CART_CHECK_MAX_AGE_DEFAULT_S : Number(o.cartCheckMaxAgeS);
		if (!Number.isInteger(cartCheckMaxAgeS) || cartCheckMaxAgeS < CART_CHECK_MAX_AGE_MIN_S || cartCheckMaxAgeS > CART_CHECK_MAX_AGE_MAX_S) {
			bad(`Snapshot Max Age Must Be ${CART_CHECK_MAX_AGE_MIN_S} To ${CART_CHECK_MAX_AGE_MAX_S} s`);
		}
	}
	const touchTip = cleanTouchTip(o.touchTipSpeed, o.touchTipRadius);
	const rowsPerTrip = o.rowsPerTrip == null || o.rowsPerTrip === '' ? 1 : Number(o.rowsPerTrip);
	if (rowsPerTrip !== 1 && rowsPerTrip !== 2) bad('Rows Per Trip Must Be 1 Or 2');
	return {
		carts,
		fluid,
		liftMode,
		...(safeTravelZ !== undefined ? { safeTravelZ } : {}),
		...(rowsPerTrip === 2 ? { rowsPerTrip: 2 as const } : {}),
		finalHome: bool(o.finalHome, false, 'Final Home'),
		chainGrab: bool(o.chainGrab, true, 'Chain Grab'),
		scanSource,
		lookahead,
		...(delays ? { delays } : {}),
		...(cartCheck === 'prefetched' ? { cartCheck, cartCheckMaxAgeS } : {}),
		...touchTip
	};
}

function cleanName(raw: unknown): string {
	const name = String(raw ?? '').trim().replace(/\s+/g, ' ');
	if (!name) throw new StepProgramError(400, 'Name Required');
	if (name.length > 100) throw new StepProgramError(400, 'Name Too Long');
	return name;
}

async function loadRobot(robotId: string): Promise<Doc> {
	if (!robotId || typeof robotId !== 'string') throw new StepProgramError(400, 'Robot Required');
	const robot = (await getRobot(robotId)) as Doc | null;
	if (!robot) throw new StepProgramError(404, 'Robot Not Found');
	return robot;
}

/** Resolve, compile, stamp, check. */
async function compileAndCheck(robot: Doc, name: string, options: CompileOptions, user: User) {
	const { program, programJson, stamp, check } = await compileWithoutSaving(robot as { _id: string; name?: string; bridgeDeviceId?: string }, name, options, user.username);
	return { program, programJson, stamp, check };
}

async function loadProgram(id: string, w: RunWriter = cloudRunWriter): Promise<Doc> {
	if (!id || typeof id !== 'string') throw new StepProgramError(400, 'Step Program Required');
	await connectDB();
	const d = await w.find('StepProgram', id);
	if (!d) throw new StepProgramError(404, 'Step Program Not Found');
	return d;
}

/** Resolve every input from BIMS (spec §5), compile, check, save. */
export async function compileStepProgram(user: User, input: { robotId: string; name: string; options: CompileOptions }): Promise<StepProgramDetail> {
	return compileStepProgramWith(cloudRunWriter, user, input);
}

/** compileStepProgram through a writer (Floor Write API runs.startRun). */
export async function compileStepProgramWith(w: RunWriter, user: User, input: { robotId: string; name: string; options: CompileOptions }): Promise<StepProgramDetail> {
	await connectDB();
	const name = cleanName(input?.name);
	const options = cleanCompileOptions(input?.options);
	const robot = await loadRobot(input?.robotId);
	const slot = robotSlot(robot);
	const c = await compileAndCheck(robot, name, options, user);
	const _id = generateId();
	await w.insert('StepProgram', {
		_id,
		name,
		robot: { _id: String(robot._id), name: String(robot.name ?? robot._id), slot },
		fluid: options.fluid,
		carts: options.carts,
		options,
		programJson: c.programJson,
		stamp: c.stamp,
		check: c.check,
		version: 1,
		archived: false,
		createdBy: opRef(user),
		updatedBy: opRef(user)
	});
	await w.audit(user, 'step_program.compile', PROGRAMS, _id, {
		name,
		robotId: String(robot._id),
		options,
		stamp: c.stamp,
		checkOk: c.check.ok,
		errors: c.check.errors?.length ?? 0,
		warnings: c.check.warnings?.length ?? 0,
		inputs: c.program.meta?.inputs ?? null
	});
	return detailOf((await w.find('StepProgram', _id)) as Doc);
}

export async function setStepProgramArchived(user: User, id: string, archived: boolean, w: RunWriter = cloudRunWriter): Promise<void> {
	const d = await loadProgram(id, w);
	if (!!d.archived === !!archived) return;
	await w.update('StepProgram', String(d._id), { $set: { archived: !!archived, updatedBy: opRef(user) } });
	await w.audit(user, archived ? 'step_program.archive' : 'step_program.restore', PROGRAMS, String(d._id), { name: d.name, archived: !!archived });
}

const ROBOT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Before a start, the BIMS tip cursor must still be the program's first tip, taken
 * exactly (2026-12-09: the tip BIMS shows is the tip the run takes). Null = fine.
 * startStepRunFromSetup rebuilds the program and tries again on either answer.
 */
export const TIP_MOVED = 'Next Tip Changed While Starting';
export const TIP_UNREAD = 'Next Tip Not Read';

export async function tipCursorProblem(robotId: string, setup: StepProgram['setup']): Promise<string | null> {
	const tipName = setup.labware.find((l) => l.role === 'tiprack')?.loadName;
	if (!tipName) return null;
	const cur = await nextStudioTipWell(robotId, profileForTiprack(tipName));
	if (!setup.tipIndexExact) return TIP_UNREAD;
	if (cur.index !== setup.firstTipIndex) return TIP_MOVED;
	return null;
}

/** The runner version a reagent program needs (STEP-PROGRAM-1 §14.24). */
export const REAGENT_RUNNER_MIN: [number, number, number] = [0, 7, 0];

/** True when the runner's reported version ('ot2-step-runner/0.7.0') is at least `min`. */
export function runnerAtLeast(version: unknown, min: [number, number, number]): boolean {
	const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? ''));
	if (!m) return false;
	const v = [Number(m[1]), Number(m[2]), Number(m[3])];
	for (let i = 0; i < 3; i++) if (v[i] !== min[i]) return v[i] > min[i];
	return true;
}

/** Queue a run of a checked program; the robot's runner picks it up. */
/**
 * Floor-only robot control ($lib/server/robot-control.ts): a run commands the robot and its arm,
 * so Start, Pause, Resume and Grab Tip From are refused off the floor for a Set with
 * robotControl 'floor'. Stop and Recover always work.
 */
async function requireRobotControl(robotId: string): Promise<void> {
	if (!robotId) return;
	const refusal = await robotControlRefusal(await setForRobot(robotId));
	if (refusal) throw new StepProgramError(ROBOT_CONTROL_STATUS, refusal);
}

export async function startStepRun(user: User, input: { programId: string; tiprackRefilled: boolean }): Promise<StepRunView> {
	return startStepRunWith(cloudRunWriter, user, input);
}

/**
 * The robot has an active step run. The cloud's writer first fails queued runs no runner
 * took (reapStaleQueued). The API writer only reads: the floor ends a stale run with
 * runs.finishRun before it asks for a Start, so this check sees committed data.
 */
async function activeOn(w: RunWriter, robotId: string): Promise<boolean> {
	if (!w.transactional) return stepRunActiveOn(robotId);
	await connectDB();
	return !!(await StepProgramRun.exists({ 'robot._id': robotId, status: { $in: [...ACTIVE_STATUSES] } }));
}

/** startStepRun through a writer (Floor Write API runs.startRun). */
export async function startStepRunWith(w: RunWriter, user: User, input: { programId: string; tiprackRefilled: boolean }): Promise<StepRunView> {
	await connectDB();
	const tiprackRefilled = input?.tiprackRefilled === true;
	const d = await loadProgram(String(input?.programId ?? ''), w);
	// Robot control on the floor only: a Start from a Vercel page is refused while the floor is alive;
	// a Start the floor sends through the Floor Write API (transactional writer) is the floor's own.
	if (!w.transactional) await requireRobotControl(String(d.robot?._id ?? ''));
	if (d.archived) throw new StepProgramError(409, 'Program Archived');
	if ((d.check as Partial<CheckResult> | null)?.ok !== true) throw new StepProgramError(409, 'Program Check Not Ok');
	if (stampOf(String(d.programJson)) !== d.stamp) throw new StepProgramError(409, 'Program Stamp Mismatch');
	// Real runs only (2026-12-07): an older dry program is refused before anything is claimed.
	if (d.fluid === 'dry') throw new StepProgramError(409, 'Only Real Wax Runs');
	const program = JSON.parse(String(d.programJson)) as StepProgram;
	const robotId = String(d.robot?._id ?? '');
	const robot = await loadRobot(robotId);
	if (await activeOn(w, robotId)) throw new StepProgramError(409, 'Step Program Run Active');
	const conflict = await findRobotConflict(robotId);
	if (conflict) throw new StepProgramError(409, `Robot Busy: ${conflict.message}`);
	const deviceId = runnerDeviceIdForRobot(robot as { name?: string; bridgeDeviceId?: string });
	if (!deviceId) throw new StepProgramError(409, 'Robot Has No Slot Name');
	const rs = await runnerState(deviceId);
	if (!rs.fresh) throw new StepProgramError(409, 'Runner Offline');
	const reagent = d.fluid === 'reagent';
	// A reagent program needs runner 0.7.0 (tube models, per-tube sources, the reagent tracker, probe geometry).
	if (reagent && !runnerAtLeast(rs.doc?.version, REAGENT_RUNNER_MIN)) throw new StepProgramError(409, `Runner Must Be ${REAGENT_RUNNER_MIN.join('.')} Or Newer For Reagent`);
	if (!tiprackRefilled) {
		const tip = await tipCursorProblem(robotId, program.setup);
		if (tip) throw new StepProgramError(409, tip);
	}
	const settings = await getSettings(await setForRobot(robotId));
	const carts = Number(d.carts) || Number(program.meta?.carts) || 0;
	// The run records its wax source lot (2026-12-10), checked as the wax wizard checks it: chosen, found, enough wax.
	// A reagent run records its assay, Research Run and fill lot instead, checked as the reagent wizard checks them.
	const waxSourceLot = reagent ? null : (settings.waxSourceLot ?? null);
	let reagentFields: Record<string, unknown> = {};
	if (reagent) {
		// Through the API no fill lot is opened here: Setup's Fill Lot step must have picked today's.
		const r = await reagentStartRecord(settings, { actor: user.username ?? String(user._id), noOpen: w.transactional });
		if ('error' in r) throw new StepProgramError(409, r.error);
		reagentFields = r.fields;
	} else {
		const lotProblem = await waxLotProblem(waxSourceLot, carts);
		if (lotProblem) throw new StepProgramError(409, lotProblem);
	}

	const batchNote = reagent ? todaysBatchNote(settings.batchNote) : null;
	const runId = generateId();
	const leaseSet = await setForRobot(robotId);
	try {
		await w.claimRunLease(runId, user.username, leaseSet);
	} catch (e) {
		if (e instanceof ArmMotionBusy) throw new StepProgramError(409, `Arm Busy: ${e.holder.label}`);
		throw e;
	}
	const now = w.now();
	const waxRunId = reagent ? null : generateId();
	const reagentRunId = reagent ? generateId() : null;
	const robotRef = { _id: String(robot._id), name: String(robot.name ?? robot._id) };
	const fluid = reagent ? ('reagent' as const) : ('wax' as const);
	let runDoc: Doc = {};
	const plural = carts === 1 ? '' : 's';
	try {
		if (reagentRunId) {
			await w.insert('ReagentBatchRecord', {
				_id: reagentRunId,
				robot: robotRef,
				...reagentFields,
				operator: opRef(user),
				status: 'Loading',
				cartridgesFilled: [],
				plannedCartridgeCount: carts,
				plannedCountAt: now,
				setupTimestamp: now,
				pipetteTipState: { before: { nextTipIndex: tiprackRefilled ? 0 : program.setup.firstTipIndex, capturedAt: now } },
				notes: [
					{
						_id: generateId(),
						body: settings.scanPresenceOnly
							? `Robot-arm Step Program reagent run (experimental), BARCODE PRESENT ONLY: run ${runId} of "${d.name}" (${carts} cart${plural}); reagent is dispensed but no cart is put on this run.`
							: `Robot-arm Step Program reagent run (experimental): run ${runId} of "${d.name}" (${carts} cart${plural}) at the taught stage location.`,
						phase: 'reagent_run',
						author: opRef(user),
						createdAt: now
					},
					// Setup's Batch Note saved today (the wizard's reagent_prep note): each filled cart gets it at the end.
					...(batchNote ? [batchNoteEntryFrom(batchNote)] : [])
				]
			});
			// Written with strict off as before; the schema declares them since 2026-12-11 (the API writer checks them).
			await w.update('ReagentBatchRecord', reagentRunId, { $set: { 'armReagentFill.stepProgramRunId': runId, 'armReagentFill.experimental': true } }, { looseFields: true });
		}
		if (waxRunId) await w.insert('WaxFillingRun', {
			_id: waxRunId,
			robot: robotRef,
			operator: opRef(user),
			status: 'Loading',
			waxSourceLot: waxSourceLot ?? undefined,
			cartridgeIds: [],
			plannedCartridgeCount: carts,
			setupTimestamp: now,
			armWaxFill: { oneRunPerLoop: true },
			pipetteTipState: { before: { nextTipIndex: tiprackRefilled ? 0 : program.setup.firstTipIndex, capturedAt: now } },
			notes: [
				{
					_id: generateId(),
					body: settings.scanPresenceOnly
						? `Robot-arm Step Program run (experimental), BARCODE PRESENT ONLY: run ${runId} of "${d.name}" (${carts} cart${plural}); wax is dispensed but no cart is put on this run.`
						: `Robot-arm Step Program run (experimental): run ${runId} of "${d.name}" (${carts} cart${plural}) at the taught stage location.`,
					phase: 'wax_run',
					author: opRef(user),
					createdAt: now
				}
			]
		});
		// Spec §9.3 armWaxFill.stepProgramRunId / experimental: written with strict off as before; declared since 2026-12-11.
		if (waxRunId) await w.update('WaxFillingRun', waxRunId, { $set: { 'armWaxFill.stepProgramRunId': runId, 'armWaxFill.experimental': true } }, { looseFields: true });
		runDoc = {
			_id: runId,
			programId: String(d._id),
			programName: String(d.name),
			programVersion: Number(d.version) || 1,
			programJson: String(d.programJson),
			stamp: String(d.stamp),
			robot: { ...robotRef, slot: robotSlot(robot as { name?: string; bridgeDeviceId?: string }) },
			deviceId,
			status: 'queued',
			fluid,
			carts,
			tiprackRefilled,
			scanPresenceOnly: settings.scanPresenceOnly,
			skipTipCalError: settings.skipTipCalError,
			cartPosition: settings.cartPosition,
			control: [],
			controlSeq: 0,
			cartOutcomes: Array.from({ length: carts }, (_, k) => ({ cart: k + 1 })),
			current: { ot2: null, arm: null },
			links: { arm: null, bims: null },
			waxRunId,
			reagentRunId,
			waxSourceLot,
			startedBy: opRef(user),
			startedAt: now
		};
		await w.insert('StepProgramRun', runDoc);
	} catch (e) {
		// The API writer's transaction takes everything back; the cloud's writes are undone by hand.
		if (w.transactional) {
			if (e instanceof ArmMotionBusy) throw new StepProgramError(409, `Arm Busy: ${e.holder.label}`);
			throw e;
		}
		await releaseArmMotion(leaseOwner(runId), 0, await setForRobot(robotId));
		if (waxRunId) await WaxFillingRun.updateOne({ _id: waxRunId }, { $set: { status: 'aborted', abortReason: 'step program run did not start', runEndTime: new Date() } }).catch(() => null);
		if (reagentRunId) {
			const end = new Date();
			await ReagentBatchRecord.updateOne({ _id: reagentRunId }, { $set: { status: 'Aborted', abortReason: 'step program run did not start', runEndTime: end, robotReleasedAt: end } }).catch(() => null);
		}
		if ((e as { code?: number })?.code === 11000) throw new StepProgramError(409, 'Robot Busy');
		throw e;
	}
	// Two starts raced past the active check: the older run stands. (API writer: the two Starts write
	// the same arm lease row in their transactions, so one of them is aborted there instead.)
	if (!w.transactional) {
		const actives = (await StepProgramRun.find({ 'robot._id': robotId, status: { $in: [...ACTIVE_STATUSES] } })
			.sort({ startedAt: 1, _id: 1 })
			.select('_id')
			.lean()) as Doc[];
		if (actives.length > 1 && String(actives[0]._id) !== runId) {
			await endRunInBims(runId, 'failed', 'Another Step Program Run Is Active', user);
			throw new StepProgramError(409, 'Step Program Run Active');
		}
	}
	// A hand-set next tip stays until the run picks a tip up (runner.ts applyTips, 2026-12-09).
	if (waxRunId) await w.audit(user, 'step_program.wax_run_create', 'wax_filling_runs', waxRunId, { stepProgramRunId: runId, fluid, carts, waxSourceLot });
	if (reagentRunId) await w.audit(user, 'step_program.reagent_run_create', 'reagent_batch_records', reagentRunId, { stepProgramRunId: runId, fluid, carts, ...reagentFields });
	await w.audit(user, 'step_program.run_start', RUNS, runId, {
		programId: String(d._id),
		programVersion: d.version ?? 1,
		stamp: d.stamp,
		robotId,
		deviceId,
		tiprackRefilled,
		waxRunId,
		reagentRunId,
		waxSourceLot,
		fluid,
		carts,
		scanPresenceOnly: settings.scanPresenceOnly,
		skipTipCalError: settings.skipTipCalError
	});
	// API writer: nothing is committed yet, so the view comes from the row it wrote.
	return w.transactional ? runView((await w.find('StepProgramRun', runId)) ?? runDoc) : (await getStepRun(runId))!;
}

// ── Run tab start (2026-12-07): the Run card's own controls start a step run ──
// No saved program is chosen: Start compiles one from today's Setup (channels,
// animations, calibration, tip cursor) plus the Run Mode settings below, checks
// it and starts it. The options not on the Run tab: lift to Z home, chained
// withdraw + grab, the OT-2 scanner, no final home and lookahead 3 (2026-12-08:
// the runner homes in its setup only when something changed).

export interface StepRunOptions {
	cartCheck: 'live' | 'prefetched';
	cartCheckMaxAgeS: number;
	/** mm/s */
	touchTipSpeed: number;
	/** Fraction of the well radius. */
	touchTipRadius: number;
	/** 'home' = a Z home at every lift; 'safeHeight' = a straight rise to safeTravelZ where the arm cannot be moving. */
	liftMode: 'home' | 'safeHeight';
	/** Tip-end Z for Safe Height travel, mm. */
	safeTravelZ: number;
	/** Rows filled per trip to the wax tube: 2 = two rows share a trip (default since 2026-12-08), 1 = the .py's one. */
	rowsPerTrip: 1 | 2;
}

export type StepRunOptionsInput = {
	cartCheck?: unknown;
	cartCheckMaxAgeS?: unknown;
	touchTipSpeed?: unknown;
	touchTipRadius?: unknown;
	liftMode?: unknown;
	safeTravelZ?: unknown;
	rowsPerTrip?: unknown;
};

/**
 * Safe Travel Z, tip end (2026-12-08): 140 clears the scan point (129.75) by 10 mm and the scanner holder
 * (nozzle 112.4) by about 66 mm; under the lifted height (150) the runner's collision guard still covers the stage.
 */
export const SAFE_TRAVEL_Z_DEFAULT = 140;
export const SAFE_TRAVEL_Z_MIN = 130;
export const SAFE_TRAVEL_Z_MAX = 149;

// Pre-fetched is the default: it is what the experimental mode is testing (2026-12-07). Live stays an option.
export const STEP_RUN_OPTIONS_DEFAULT: StepRunOptions = {
	cartCheck: 'prefetched',
	cartCheckMaxAgeS: CART_CHECK_MAX_AGE_DEFAULT_S,
	touchTipSpeed: TOUCH_TIP_SPEED_MM_S,
	touchTipRadius: TOUCH_TIP_RADIUS,
	// Safe Height is the Experimental default (Alejandro, 2026-12-08, after the B07 test run).
	liftMode: 'safeHeight',
	safeTravelZ: SAFE_TRAVEL_Z_DEFAULT,
	rowsPerTrip: 2
};

/** Untrusted form values → StepRunOptions, or a StepProgramError(400). */
export function cleanStepRunOptions(raw: StepRunOptionsInput): StepRunOptions {
	const cartCheck = raw.cartCheck === 'live' ? 'live' : raw.cartCheck === 'prefetched' || raw.cartCheck == null || raw.cartCheck === '' ? 'prefetched' : null;
	if (!cartCheck) throw new StepProgramError(400, 'Cart Check Must Be Live Or Pre-fetched');
	const age = raw.cartCheckMaxAgeS == null || raw.cartCheckMaxAgeS === '' ? CART_CHECK_MAX_AGE_DEFAULT_S : Number(raw.cartCheckMaxAgeS);
	if (!Number.isInteger(age) || age < CART_CHECK_MAX_AGE_MIN_S || age > CART_CHECK_MAX_AGE_MAX_S) {
		throw new StepProgramError(400, `Snapshot Max Age Must Be ${CART_CHECK_MAX_AGE_MIN_S} To ${CART_CHECK_MAX_AGE_MAX_S} s`);
	}
	const liftMode = raw.liftMode === 'home' ? 'home' : raw.liftMode === 'safeHeight' || raw.liftMode == null || raw.liftMode === '' ? 'safeHeight' : null;
	if (!liftMode) throw new StepProgramError(400, 'Lift Mode Must Be Home Or Safe Height');
	const safeTravelZ = raw.safeTravelZ == null || raw.safeTravelZ === '' ? SAFE_TRAVEL_Z_DEFAULT : Number(raw.safeTravelZ);
	if (!Number.isFinite(safeTravelZ) || safeTravelZ < SAFE_TRAVEL_Z_MIN || safeTravelZ > SAFE_TRAVEL_Z_MAX) {
		throw new StepProgramError(400, `Safe Travel Z Must Be ${SAFE_TRAVEL_Z_MIN} To ${SAFE_TRAVEL_Z_MAX} mm`);
	}
	const rowsPerTrip = raw.rowsPerTrip == null || raw.rowsPerTrip === '' ? 2 : Number(raw.rowsPerTrip);
	if (rowsPerTrip !== 1 && rowsPerTrip !== 2) throw new StepProgramError(400, 'Rows Per Trip Must Be 1 Or 2');
	return { cartCheck, cartCheckMaxAgeS: age, ...cleanTouchTip(raw.touchTipSpeed, raw.touchTipRadius), liftMode, safeTravelZ, rowsPerTrip };
}

function optionsFrom(s: Doc | null): StepRunOptions {
	const o = s?.stepRunOptions as Partial<StepRunOptions> | undefined;
	if (!o) return { ...STEP_RUN_OPTIONS_DEFAULT };
	try {
		return cleanStepRunOptions(o);
	} catch {
		return { ...STEP_RUN_OPTIONS_DEFAULT };
	}
}

/** The Step Program options of a Set's Setup (left out: the default Set; null: no Set row, 'default'). */
export async function getStepRunOptions(set?: RobotArmSetLike | null): Promise<StepRunOptions> {
	await connectDB();
	const settingsId = (await setKeysFor(set)).settingsId;
	return optionsFrom((await ArmWaxFillSettings.findById(settingsId).select('stepRunOptions').lean()) as Doc | null);
}

/** Saves the Run tab's Step Program settings. A Touch Tip or Lift field left out of the form keeps its saved value. */
export async function saveStepRunOptions(user: User, raw: StepRunOptionsInput, set?: RobotArmSetLike | null): Promise<StepRunOptions> {
	const settingsId = (await setKeysFor(set)).settingsId;
	const before = await getStepRunOptions(set);
	const next = cleanStepRunOptions({
		...raw,
		touchTipSpeed: raw.touchTipSpeed === undefined ? before.touchTipSpeed : raw.touchTipSpeed,
		touchTipRadius: raw.touchTipRadius === undefined ? before.touchTipRadius : raw.touchTipRadius,
		liftMode: raw.liftMode === undefined ? before.liftMode : raw.liftMode,
		safeTravelZ: raw.safeTravelZ === undefined ? before.safeTravelZ : raw.safeTravelZ,
		rowsPerTrip: raw.rowsPerTrip === undefined ? before.rowsPerTrip : raw.rowsPerTrip
	});
	if ((Object.keys(next) as (keyof StepRunOptions)[]).some((k) => before[k] !== next[k])) {
		// On the floor: settings.saveWaxFillSettings (Floor Write API, 2026-12-11).
		await saveRecord('settings.saveWaxFillSettings', ArmWaxFillSettings, settingsId, { set: { stepRunOptions: next, updatedBy: opRef(user) } });
		await audit(user, 'step_program.run_options', 'arm_wax_fill_settings', settingsId, { from: before, to: next });
	}
	return next;
}

/**
 * A wax run's CompileOptions from Setup's step run options. Cart Check is always Pre-fetched with a
 * 30 min Snapshot Max Age (Alejandro, 2026-12-10). The floor's Start builds the same (LOCAL-FIRST-1-C).
 */
export function waxStepRunCompileOptions(carts: number, o: StepRunOptions): CompileOptions {
	return {
		carts,
		fluid: 'wax',
		liftMode: o.liftMode,
		...(o.liftMode === 'safeHeight' ? { safeTravelZ: o.safeTravelZ } : {}),
		rowsPerTrip: o.rowsPerTrip,
		finalHome: false,
		chainGrab: true,
		scanSource: 'ot2-scanner',
		lookahead: LOOKAHEAD_DEFAULT,
		cartCheck: 'prefetched',
		cartCheckMaxAgeS: CART_CHECK_MAX_AGE_DEFAULT_S,
		touchTipSpeed: o.touchTipSpeed,
		touchTipRadius: o.touchTipRadius
	};
}

/** Start's refusal for a program whose check failed: the first three messages. */
export function checkFailedMessage(check: Pick<CheckResult, 'errors'>): string {
	const msgs = (check.errors ?? []).map((e) => e.message).filter(Boolean);
	return msgs.length ? `Check Failed: ${msgs.slice(0, 3).join(' · ')}${msgs.length > 3 ? ` (+${msgs.length - 3})` : ''}` : 'Check Failed';
}

/** The Run card's Start in Step Program mode: compile from Setup, check, start. */
export async function startStepRunFromSetup(user: User, input: { robotId: string; carts: number; tiprackRefilled: boolean }): Promise<StepRunView> {
	return startStepRunFromSetupWith(cloudRunWriter, user, input);
}

/** startStepRunFromSetup through a writer: the Floor Write API's runs.startRun runs exactly this. */
export async function startStepRunFromSetupWith(w: RunWriter, user: User, input: { robotId: string; carts: number; tiprackRefilled: boolean }): Promise<StepRunView> {
	await connectDB();
	const robotId = String(input?.robotId ?? '');
	if (!ROBOT_ID_RE.test(robotId)) throw new StepProgramError(400, 'No Robot Chosen');
	if (!w.transactional) await requireRobotControl(robotId);
	if (await activeOn(w, robotId)) throw new StepProgramError(409, 'Step Program Run Active');
	// The Setup of the robot's Set ('default' for Set 1 and for a robot in no Set).
	const set = await setForRobot(robotId);
	const o = await getStepRunOptions(set);
	const carts = Number(input?.carts);
	if (!Number.isInteger(carts) || carts < 1 || carts > 24) throw new StepProgramError(400, 'Runs Must Be 1 To 24');
	// Setup's Fill (2026-12-10). Reagent lifts to a Z home at every lift whatever Lift Mode says: Safe Height
	// needs the p300 tip's measured height (REAGENT_LIFT_MODE_REFUSAL). Rows Per Trip and Touch Tip are wax
	// settings; the reagent program uses the .py's (one trip per reagent and cart, touch_tip() defaults).
	const reagent = (await getSettings(set)).fillKind === 'reagent';
	// Cart Check is always Pre-fetched with a 30 min Snapshot Max Age (Alejandro, 2026-12-10): both left the
	// Setup menu, so a Setup once saved as Live or with another age no longer changes a run.
	const cartCheck = { cartCheck: 'prefetched' as const, cartCheckMaxAgeS: CART_CHECK_MAX_AGE_DEFAULT_S };
	const options: CompileOptions = reagent
		? { carts, fluid: 'reagent', liftMode: 'home', finalHome: false, chainGrab: true, scanSource: 'ot2-scanner', lookahead: LOOKAHEAD_DEFAULT, ...cartCheck }
		: waxStepRunCompileOptions(carts, o);
	const name = `${reagent ? 'Reagent ' : ''}${carts} Cart${carts === 1 ? '' : 's'}`;
	// 2026-12-09: a Next Tip that moved (or could not be read) between the build and the start is
	// never the operator's to fix: the program is built again from the cursor and started.
	for (let attempt = 1; ; attempt++) {
		const program = await compileStepProgramWith(w, user, { robotId, name, options });
		if (!program.check.ok) {
			await setStepProgramArchived(user, program._id, true, w);
			throw new StepProgramError(409, checkFailedMessage(program.check));
		}
		try {
			return await startStepRunWith(w, user, { programId: program._id, tiprackRefilled: input?.tiprackRefilled === true });
		} catch (e) {
			const tipRace = e instanceof StepProgramError && (e.message === TIP_MOVED || e.message === TIP_UNREAD);
			// API writer: any other refusal rolls the whole call back, so there is nothing to archive.
			if (w.transactional && !tipRace) throw e;
			await setStepProgramArchived(user, program._id, true, w).catch(() => null);
			if (!tipRace || attempt >= START_TIP_ATTEMPTS) throw e;
		}
	}
}

/** How many times Start builds the program again when the Next Tip moved under it. */
const START_TIP_ATTEMPTS = 3;

/** Why a run in `status` refuses `action`, or null. Pure; exported for tests. */
export function controlRefusal(status: string, action: RunnerControlAction, controls: { action: string; ackedAt?: unknown }[]): string | null {
	if (isTerminal(status)) return 'Run Already Ended';
	if (controls.some((c) => c.action === 'stop')) return 'Stop Already Sent';
	if (action === 'stop') return null;
	if (status === 'queued') return 'Run Not Started';
	const pending = controls.filter((c) => !c.ackedAt).map((c) => c.action);
	if (action === 'pause') {
		if (status !== 'running' && status !== 'preflight') return 'Run Not Running';
		if (pending.includes('pause')) return 'Pause Already Sent';
		return null;
	}
	if (action === 'resume') {
		if (status !== 'paused') return 'Run Not Paused';
		if (pending.includes('resume')) return 'Resume Already Sent';
		return null;
	}
	if (action.startsWith('retryTip:')) {
		// Try Again At (2026-12-08): the runner takes it from a pick-up until the probe confirms the tip.
		if (status !== 'running' && status !== 'paused') return 'Run Not Running';
		if (pending.some((a) => a.startsWith('retryTip:'))) return 'Grab Tip Already Sent';
		return null;
	}
	return 'Unknown Action';
}

export async function controlStepRun(user: User, runId: string, action: RunnerControlAction): Promise<StepRunView> {
	return controlStepRunWith(cloudRunWriter, user, runId, action);
}

/** The run as the page shows it after a change: the API writer reads it inside its own transaction. */
async function viewAfter(w: RunWriter, runId: string): Promise<StepRunView> {
	if (!w.transactional) return (await getStepRun(runId))!;
	return runView((await w.find('StepProgramRun', runId))!);
}

/** controlStepRun through a writer (Floor Write API runs.controlRun). */
export async function controlStepRunWith(w: RunWriter, user: User, runId: string, action: RunnerControlAction): Promise<StepRunView> {
	if (action !== 'pause' && action !== 'resume' && action !== 'stop' && !/^retryTip:[A-H](?:[1-9]|1[0-2])$/.test(action)) throw new StepProgramError(400, 'Unknown Action');
	await connectDB();
	const run = w.transactional ? await w.find('StepProgramRun', runId) : ((await StepProgramRun.findById(runId).select('-programJson').lean()) as Doc | null);
	if (!run) throw new StepProgramError(404, 'Run Not Found');
	// Held by the floor: Stop is sent down to it, Pause / Resume / Grab Tip From are refused.
	// Through the API (the floor itself asking) a run it holds is the floor's own to control.
	if (run.floorHeld) {
		if (w.transactional) throw new StepProgramError(409, HELD_BY_THE_FLOOR);
		await floorHeldControl(user, run, action);
		return (await getStepRun(runId))!;
	}
	if (action !== 'stop' && !w.transactional) await requireRobotControl(String(run.robot?._id ?? ''));
	if (action === 'stop' && !isTerminal(String(run.status)) && run.status !== 'queued') {
		// A runner silent for minutes cannot act on a stop: end the run here so the robot is not held forever.
		// Checked before the refusals: a runner that died after a first Stop still lets a second Stop end the run.
		const { doc } = await runnerState(String(run.deviceId));
		const last = Math.max(doc?.lastSeenAt ? new Date(doc.lastSeenAt).getTime() : 0, run.lastEventAt ? new Date(run.lastEventAt).getTime() : 0);
		if (Date.now() - last > RUNNER_SILENT_MS) {
			await endRunWith(w, String(run._id), 'stopped', 'Stopped In BIMS: Runner Silent', user);
			await w.audit(user, 'step_program.control', RUNS, String(run._id), { action, seq: null, endedInBims: true, runnerSilent: true });
			return viewAfter(w, runId);
		}
	}
	const refusal = controlRefusal(String(run.status), action, run.control ?? []);
	if (refusal) throw new StepProgramError(409, refusal);
	if (action === 'stop' && run.status === 'queued') {
		await endRunWith(w, String(run._id), 'stopped', 'Stopped Before The Runner Took It', user);
		await w.audit(user, 'step_program.control', RUNS, String(run._id), { action, seq: null, endedInBims: true });
		return viewAfter(w, runId);
	}
	const seq = (Number(run.controlSeq) || 0) + 1;
	if (w.transactional) {
		// Read in this transaction: a control or status change landing meanwhile aborts it (write conflict).
		if (!ACTIVE_STATUSES.includes(run.status)) throw new StepProgramError(409, 'Run Changed, Try Again');
		await w.update('StepProgramRun', runId, { $set: { controlSeq: seq }, $push: { control: { seq, action, by: opRef(user), at: w.now(), ackedAt: null } } });
		await w.audit(user, 'step_program.control', RUNS, runId, { action, seq, status: run.status });
		return viewAfter(w, runId);
	}
	const r = await StepProgramRun.updateOne(
		{ _id: run._id, controlSeq: Number(run.controlSeq) || 0, status: { $in: [...ACTIVE_STATUSES] } },
		{ $set: { controlSeq: seq }, $push: { control: { seq, action, by: opRef(user), at: new Date(), ackedAt: null } } }
	);
	if (!(r as { modifiedCount?: number }).modifiedCount) throw new StepProgramError(409, 'Run Changed, Try Again');
	await audit(user, 'step_program.control', RUNS, String(run._id), { action, seq, status: run.status });
	return (await getStepRun(runId))!;
}

export async function getActiveStepRun(robotId: string): Promise<StepRunView | null> {
	await connectDB();
	await reapStaleQueued({ 'robot._id': robotId });
	const d = (await StepProgramRun.findOne({ 'robot._id': robotId, status: { $in: [...ACTIVE_STATUSES] } })
		.sort({ startedAt: -1 })
		.select('-programJson')
		.lean()) as Doc | null;
	return d ? runView(d) : null;
}

export async function getStepRun(runId: string): Promise<StepRunView | null> {
	await connectDB();
	let d = (await StepProgramRun.findById(runId).select('-programJson').lean()) as Doc | null;
	if (d && isTerminal(d.status) && !d.finalizedAt) {
		await ensureFinalized(String(d._id));
		d = (await StepProgramRun.findById(runId).select('-programJson').lean()) as Doc | null;
	}
	return d ? runView(d) : null;
}

/** True while a Step Program run is queued/preflight/running/paused/stopping on this robot (the Start guard). */
export async function stepRunActiveOn(robotId: string): Promise<boolean> {
	await connectDB();
	await reapStaleQueued({ 'robot._id': robotId });
	return !!(await StepProgramRun.exists({ 'robot._id': robotId, status: { $in: [...ACTIVE_STATUSES] } }));
}

/**
 * The Run tab's Recover during a step run (spec §14.19): every active run on the
 * robot is failed in BIMS with "Recover" and the runner is told 'abort' (it stops
 * with no motion, no Safe Stop). The end effects close the wax run and leave its
 * carts as they are; no cart is sorted. The page then force-resets the robot as
 * it always does. Returns the ended run, or null when none was active.
 */
export async function recoverStepRun(user: User, robotId: string): Promise<StepRunView | null> {
	return recoverStepRunWith(cloudRunWriter, user, robotId);
}

/** recoverStepRun through a writer (Floor Write API runs.recoverRun). */
export async function recoverStepRunWith(w: RunWriter, user: User, robotId: string): Promise<StepRunView | null> {
	if (!robotId) throw new StepProgramError(400, 'No Robot Chosen');
	await connectDB();
	const actives = (await StepProgramRun.find({ 'robot._id': robotId, status: { $in: [...ACTIVE_STATUSES] } })
		.sort({ startedAt: -1 })
		.select('_id status floorHeld')
		.lean()) as Doc[];
	if (actives.some((a) => a.floorHeld)) throw new StepProgramError(409, HELD_BY_THE_FLOOR);
	let ended: string | null = null;
	for (const a of actives) {
		const id = String(a._id);
		if (await endRunWith(w, id, 'failed', 'Recover', user, { control: 'abort', leaveCarts: true })) {
			await w.audit(user, 'step_program.recover', RUNS, id, { robotId, statusBefore: a.status, leaveCarts: true });
			ended ??= id;
		}
	}
	return ended ? await viewAfter(w, ended) : null;
}

// ── Runner side (routes under /api/agent/step-runner, AGENT_API_KEY) ────────

export interface RunnerAssignment {
	runId: string;
	/** The exact JSON text of the program; the runner hashes these bytes. */
	programJson: string;
	stamp: string;
	/** Credentials-free settings the runner needs for this run. */
	tiprackRefilled: boolean;
	/** Setup's Skip Tip Calibration Error: the probe's switches are stood in for (runner 0.6.3+). */
	skipTipCalError: boolean;
	controlSeq: number;
	/**
	 * Cart Check Pre-fetched only (spec §14.22): what the runner decides carts
	 * from, taken when the assignment is handed out. Absent for a Live program,
	 * and when it could not be taken (the runner then asks live).
	 */
	cartSnapshot?: CartSnapshot;
}

export async function runnerAssignment(deviceId: string, waitMs: number, signal?: AbortSignal): Promise<RunnerAssignment | null> {
	return runner.runnerAssignment(deviceId, waitMs, signal);
}
/** Store events (dedupe on runId+seq), apply their effects, answer with the newest control. */
export async function runnerEvents(
	deviceId: string,
	runId: string,
	events: RunnerEvent[]
): Promise<{ accepted: number; control: { seq: number; action: RunnerControlAction } | null }> {
	return runner.runnerEvents(deviceId, runId, events);
}
export async function runnerControl(
	deviceId: string,
	runId: string,
	afterSeq: number,
	waitMs: number,
	signal?: AbortSignal
): Promise<{ seq: number; action: RunnerControlAction } | null> {
	return runner.runnerControl(deviceId, runId, afterSeq, waitMs, signal);
}
export async function runnerHeartbeat(deviceId: string, body: unknown): ReturnType<typeof runner.runnerHeartbeat> {
	return runner.runnerHeartbeat(deviceId, body);
}
export async function runnerCheckCart(deviceId: string, runId: string, cart: number, barcode: string): Promise<{ decision: 'fill' | 'skip'; reason: string | null }> {
	return runner.runnerCheckCart(deviceId, runId, cart, barcode);
}

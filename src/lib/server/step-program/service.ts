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
	ArmWaxFillRun,
	ArmWaxFillSettings,
	RobotSoftwareVersion,
	StepProgram as StepProgramModel,
	StepProgramRun,
	StepProgramRunner,
	WaxFillingRun
} from '$lib/server/db';
import { getSettings } from '$lib/server/arm-wax-fill';
import { getRobot } from '$lib/server/opentrons/proxy';
import { findRobotConflict } from '$lib/server/manufacturing/resource-locks';
import { nextStudioTipWell, profileForTiprack } from '$lib/server/opentrons/tip-cursor';
import { ArmMotionBusy, releaseArmMotion } from '$lib/server/robot-arm-motion';
import { ACTIVE_STATUSES, audit, iso, isTerminal, opRef, runChecker, stampOf } from './common';
import { applyStructureEdit, applyValueEdits } from './edits';
import { compileWithoutSaving } from './preview';
import { robotSlot, runnerDeviceIdForRobot } from './devices';
import { RUNNER_FRESH_MS, RUNNER_SILENT_MS, claimRunLease, endRunInBims, ensureFinalized, leaseOwner, reapStaleQueued, runView, runnerState } from './runs';
import { versionLabel, versionWarning } from './software-version';
import * as runner from './runner';

export class StepProgramError extends Error {
	constructor(
		public status: number,
		message: string
	) {
		super(message);
		this.name = 'StepProgramError';
	}
}

type User = { _id: string; username: string };

export type RunMode = 'protocol' | 'step-program';

export type { CompileOptions } from '$lib/step-program/types';

export interface StepProgramSummary {
	_id: string;
	name: string;
	robot: { _id: string; name: string };
	fluid: 'wax' | 'dry';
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

/** One value edit on the Teach page. path is a dot path inside the step, e.g. "to.z", "volume", "seconds". */
export interface StepEdit {
	track: 'ot2' | 'arm' | 'safeStop';
	stepId: string;
	path: string;
	value: number | string | boolean;
}

/** Structure edits allowed in v1 (re-checked after every edit). */
export type StepStructureEdit =
	| { op: 'delete'; track: 'ot2' | 'arm'; stepId: string }
	| { op: 'moveUp' | 'moveDown'; track: 'ot2' | 'arm'; stepId: string }
	| { op: 'insertAfter'; track: 'ot2' | 'arm'; afterStepId: string; step: { type: 'pausePoint' | 'note' | 'delay'; label: string; message?: string; text?: string; seconds?: number } };

export type StepRunStatus = 'queued' | 'preflight' | 'running' | 'paused' | 'stopping' | 'completed' | 'stopped' | 'failed';

export interface StepRunView {
	_id: string;
	programId: string;
	programName: string;
	robot: { _id: string; name: string };
	status: StepRunStatus;
	fluid: 'wax' | 'dry';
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
}

export interface RunModeReadiness {
	mode: RunMode;
	/** Step Program may be switched on. */
	ready: boolean;
	/** Title Case short reasons when not ready: "Runner Not Installed", "Runner Offline", "Robot Busy". */
	reasons: string[];
	runner: { deviceId: string; lastSeenAt: string; version: string; robotSoftware: string | null; armLink: boolean | null } | null;
	/** "Robot Software Changed" warning text, when the robot's version moved since it was first seen. */
	versionWarning: string | null;
	/** A Step Program run is active on this robot (switching back to Protocol is refused). */
	activeRunId: string | null;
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
		fluid: d.fluid === 'dry' ? 'dry' : 'wax',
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
	const fluid = o.fluid === 'wax' || o.fluid == null || o.fluid === '' ? ('wax' as const) : bad('Only Real Wax Runs');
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

async function loadProgram(id: string): Promise<Doc> {
	if (!id || typeof id !== 'string') throw new StepProgramError(400, 'Step Program Required');
	await connectDB();
	const d = (await StepProgramModel.findById(id).lean()) as Doc | null;
	if (!d) throw new StepProgramError(404, 'Step Program Not Found');
	return d;
}

/** Save a new program text on an existing program (optimistic on its version). */
async function saveNewVersion(user: User, d: Doc, programJson: string, check: CheckResult, extra: Record<string, unknown> = {}): Promise<Doc> {
	const r = await StepProgramModel.updateOne(
		{ _id: d._id, version: d.version ?? 1 },
		{ $set: { programJson, stamp: stampOf(programJson), check, updatedBy: opRef(user), ...extra }, $inc: { version: 1 } }
	);
	if (!(r as { modifiedCount?: number }).modifiedCount) throw new StepProgramError(409, 'Program Changed, Reload');
	return (await StepProgramModel.findById(d._id).lean()) as Doc;
}

export async function listStepPrograms(robotId?: string, includeArchived = false): Promise<StepProgramSummary[]> {
	await connectDB();
	const q: Record<string, unknown> = {};
	if (robotId) q['robot._id'] = robotId;
	if (!includeArchived) q.archived = { $ne: true };
	const rows = (await StepProgramModel.find(q).select('-programJson').sort({ updatedAt: -1 }).limit(500).lean()) as Doc[];
	return rows.map(summaryOf);
}

export async function getStepProgram(id: string): Promise<StepProgramDetail | null> {
	await connectDB();
	const d = (await StepProgramModel.findById(id).lean()) as Doc | null;
	return d ? detailOf(d) : null;
}

/** Resolve every input from BIMS (spec §5), compile, check, save. */
export async function compileStepProgram(user: User, input: { robotId: string; name: string; options: CompileOptions }): Promise<StepProgramDetail> {
	await connectDB();
	const name = cleanName(input?.name);
	const options = cleanCompileOptions(input?.options);
	const robot = await loadRobot(input?.robotId);
	const slot = robotSlot(robot);
	const c = await compileAndCheck(robot, name, options, user);
	const _id = generateId();
	await StepProgramModel.create({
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
	await audit(user, 'step_program.compile', PROGRAMS, _id, {
		name,
		robotId: String(robot._id),
		options,
		stamp: c.stamp,
		checkOk: c.check.ok,
		errors: c.check.errors?.length ?? 0,
		warnings: c.check.warnings?.length ?? 0,
		inputs: c.program.meta?.inputs ?? null
	});
	return detailOf((await StepProgramModel.findById(_id).lean()) as Doc);
}

/** Recompile an existing program from today's calibration and settings, keeping its options (a new version, same _id). */
export async function recompileStepProgram(user: User, id: string): Promise<StepProgramDetail> {
	const d = await loadProgram(id);
	if (d.archived) throw new StepProgramError(409, 'Program Archived');
	const robot = await loadRobot(String(d.robot?._id ?? ''));
	const options = cleanCompileOptions(d.options);
	const c = await compileAndCheck(robot, String(d.name), options, user);
	const saved = await saveNewVersion(user, d, c.programJson, c.check, { options, fluid: options.fluid, carts: options.carts });
	await audit(user, 'step_program.recompile', PROGRAMS, String(d._id), {
		fromVersion: d.version ?? 1,
		toVersion: saved.version,
		fromStamp: d.stamp,
		stamp: c.stamp,
		checkOk: c.check.ok,
		errors: c.check.errors?.length ?? 0,
		inputs: c.program.meta?.inputs ?? null
	});
	return detailOf(saved);
}

export async function editStepValues(user: User, id: string, edits: StepEdit[]): Promise<StepProgramDetail> {
	const d = await loadProgram(id);
	if (d.archived) throw new StepProgramError(409, 'Program Archived');
	const r = applyValueEdits(JSON.parse(String(d.programJson)) as StepProgram, edits);
	if ('error' in r) throw new StepProgramError(400, r.error);
	if (!r.changes.length) return detailOf(d);
	const programJson = JSON.stringify(r.program);
	const check = runChecker(r.program, new Date().toISOString());
	const saved = await saveNewVersion(user, d, programJson, check);
	await audit(user, 'step_program.edit_values', PROGRAMS, String(d._id), { version: saved.version, changes: r.changes, stamp: saved.stamp, checkOk: check.ok });
	return detailOf(saved);
}

export async function editStepStructure(user: User, id: string, edit: StepStructureEdit): Promise<StepProgramDetail> {
	const d = await loadProgram(id);
	if (d.archived) throw new StepProgramError(409, 'Program Archived');
	const r = applyStructureEdit(JSON.parse(String(d.programJson)) as StepProgram, edit, () => generateId(6));
	if ('error' in r) throw new StepProgramError(400, r.error);
	const programJson = JSON.stringify(r.program);
	const check = runChecker(r.program, new Date().toISOString());
	const saved = await saveNewVersion(user, d, programJson, check);
	await audit(user, 'step_program.edit_structure', PROGRAMS, String(d._id), { version: saved.version, ...r.summary, stamp: saved.stamp, checkOk: check.ok });
	return detailOf(saved);
}

export async function setStepProgramArchived(user: User, id: string, archived: boolean): Promise<void> {
	const d = await loadProgram(id);
	if (!!d.archived === !!archived) return;
	await StepProgramModel.updateOne({ _id: d._id }, { $set: { archived: !!archived, updatedBy: opRef(user) } });
	await audit(user, archived ? 'step_program.archive' : 'step_program.restore', PROGRAMS, String(d._id), { name: d.name, archived: !!archived });
}

const ROBOT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** robotId → mode from the settings document (lean gives a plain object; a hydrated one a Map). */
export function modeFrom(settings: Doc | null, robotId: string): RunMode {
	const m = settings?.runModeByRobot;
	const v = m instanceof Map ? m.get(robotId) : m?.[robotId];
	return v === 'step-program' ? 'step-program' : 'protocol';
}

export async function getRunMode(robotId: string): Promise<RunMode> {
	await connectDB();
	const s = (await ArmWaxFillSettings.findById('default').select('runModeByRobot').lean()) as Doc | null;
	return modeFrom(s, robotId);
}

export async function runModeReadiness(robotId: string): Promise<RunModeReadiness> {
	await connectDB();
	const mode = await getRunMode(robotId);
	const robot = (await getRobot(robotId)) as Doc | null;
	if (!robot) return { mode, ready: false, reasons: ['Robot Not Found'], runner: null, versionWarning: null, activeRunId: null };
	const deviceId = runnerDeviceIdForRobot(robot as { name?: string; bridgeDeviceId?: string });
	await reapStaleQueued({ 'robot._id': robotId });
	// A program is compiled at Start from the Run tab (no saved program needed first).
	const [rs, loop, version, active] = await Promise.all([
		runnerState(deviceId),
		ArmWaxFillRun.findOne({ status: 'running' }).select('_id').lean(),
		RobotSoftwareVersion.findById(robotId).lean(),
		StepProgramRun.findOne({ 'robot._id': robotId, status: { $in: [...ACTIVE_STATUSES] } }).sort({ startedAt: -1 }).select('_id').lean()
	]);
	const reasons: string[] = [];
	if (!rs.doc) reasons.push('Runner Not Installed');
	else if (!rs.fresh) reasons.push('Runner Offline');
	if (loop) reasons.push('Robot Busy');
	const r = rs.doc;
	const sw = r ? { api: r.robot?.apiVersion ?? null, system: r.robot?.systemVersion ?? null } : null;
	return {
		mode,
		ready: reasons.length === 0,
		reasons,
		runner: r
			? {
					deviceId: String(r._id),
					lastSeenAt: iso(r.lastSeenAt) ?? '',
					version: String(r.version ?? ''),
					robotSoftware: sw && (sw.api || sw.system) ? versionLabel(sw) : null,
					armLink: typeof r.armLink?.up === 'boolean' ? r.armLink.up : null
				}
			: null,
		versionWarning: versionWarning(version as Doc | null),
		activeRunId: active ? String((active as Doc)._id) : null
	};
}

/**
 * The Run Mode toggle (2026-12-07: one round of reads, one of writes, so the click is quick).
 * Refuses 'step-program' while its runner is not installed / offline or a Python Protocol loop
 * runs; refuses 'protocol' while a Step Program run is active.
 */
export async function saveRunMode(user: User, robotId: string, mode: RunMode): Promise<{ mode: RunMode }> {
	if (mode !== 'protocol' && mode !== 'step-program') throw new StepProgramError(400, 'Unknown Run Mode');
	if (!ROBOT_ID_RE.test(String(robotId ?? ''))) throw new StepProgramError(400, 'Robot Required');
	await connectDB();
	const toStep = mode === 'step-program';
	const [robot, s, runner, loop, active] = await Promise.all([
		getRobot(robotId) as Promise<Doc | null>,
		ArmWaxFillSettings.findById('default').select('runModeByRobot').lean() as Promise<Doc | null>,
		toStep ? (StepProgramRunner.findOne({ robotId }).sort({ lastSeenAt: -1 }).select('lastSeenAt').lean() as Promise<Doc | null>) : null,
		toStep ? ArmWaxFillRun.exists({ status: 'running' }) : null,
		toStep ? null : StepProgramRun.exists({ 'robot._id': robotId, status: { $in: [...ACTIVE_STATUSES] } })
	]);
	if (!robot) throw new StepProgramError(404, 'Robot Not Found');
	const before = modeFrom(s, robotId);
	if (toStep) {
		const reasons: string[] = [];
		if (!runner) reasons.push('Runner Not Installed');
		else if (Date.now() - new Date(runner.lastSeenAt ?? 0).getTime() > RUNNER_FRESH_MS) reasons.push('Runner Offline');
		if (loop) reasons.push('Robot Busy');
		if (reasons.length) throw new StepProgramError(409, reasons.join(', '));
	} else if (active && (await stepRunActiveOn(robotId))) {
		// Re-read with the stale-queue reap, so a run the runner never took does not hold the toggle.
		throw new StepProgramError(409, 'Step Program Run Active');
	}
	if (before !== mode) {
		await Promise.all([
			ArmWaxFillSettings.updateOne({ _id: 'default' }, { $set: { [`runModeByRobot.${robotId}`]: mode, updatedBy: opRef(user) } }, { upsert: true }),
			audit(user, 'step_program.run_mode', 'arm_wax_fill_settings', 'default', { robotId, from: before, to: mode })
		]);
	}
	return { mode };
}

/** The Run tab load: the robot's Run Mode and the Step Program settings in one read. */
export async function getStepModeSettings(robotId: string): Promise<{ mode: RunMode; options: StepRunOptions }> {
	await connectDB();
	const s = (await ArmWaxFillSettings.findById('default').select('runModeByRobot stepRunOptions').lean()) as Doc | null;
	return { mode: modeFrom(s, robotId), options: optionsFrom(s) };
}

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

/** Queue a run of a checked program; the robot's runner picks it up. */
export async function startStepRun(user: User, input: { programId: string; tiprackRefilled: boolean }): Promise<StepRunView> {
	await connectDB();
	const tiprackRefilled = input?.tiprackRefilled === true;
	const d = await loadProgram(String(input?.programId ?? ''));
	if (d.archived) throw new StepProgramError(409, 'Program Archived');
	if ((d.check as Partial<CheckResult> | null)?.ok !== true) throw new StepProgramError(409, 'Program Check Not Ok');
	if (stampOf(String(d.programJson)) !== d.stamp) throw new StepProgramError(409, 'Program Stamp Mismatch');
	// Real runs only (2026-12-07): an older dry program is refused before anything is claimed.
	if (d.fluid === 'dry') throw new StepProgramError(409, 'Only Real Wax Runs');
	const program = JSON.parse(String(d.programJson)) as StepProgram;
	const robotId = String(d.robot?._id ?? '');
	const robot = await loadRobot(robotId);
	if ((await getRunMode(robotId)) !== 'step-program') throw new StepProgramError(409, 'Run Mode Is Not Step Program');
	if (await stepRunActiveOn(robotId)) throw new StepProgramError(409, 'Step Program Run Active');
	if (await ArmWaxFillRun.exists({ status: 'running' })) throw new StepProgramError(409, 'Protocol Loop Running');
	const conflict = await findRobotConflict(robotId);
	if (conflict) throw new StepProgramError(409, `Robot Busy: ${conflict.message}`);
	const deviceId = runnerDeviceIdForRobot(robot as { name?: string; bridgeDeviceId?: string });
	if (!deviceId) throw new StepProgramError(409, 'Robot Has No Slot Name');
	if (!(await runnerState(deviceId)).fresh) throw new StepProgramError(409, 'Runner Offline');
	if (!tiprackRefilled) {
		const tip = await tipCursorProblem(robotId, program.setup);
		if (tip) throw new StepProgramError(409, tip);
	}
	const settings = await getSettings();

	const runId = generateId();
	try {
		await claimRunLease(runId, user.username);
	} catch (e) {
		if (e instanceof ArmMotionBusy) throw new StepProgramError(409, `Arm Busy: ${e.holder.label}`);
		throw e;
	}
	const now = new Date();
	const waxRunId = generateId();
	const robotRef = { _id: String(robot._id), name: String(robot.name ?? robot._id) };
	const fluid = 'wax' as const;
	const carts = Number(d.carts) || Number(program.meta?.carts) || 0;
	const plural = carts === 1 ? '' : 's';
	try {
		await WaxFillingRun.create({
			_id: waxRunId,
			robot: robotRef,
			operator: opRef(user),
			status: 'Loading',
			waxSourceLot: settings.waxSourceLot ?? undefined,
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
		// The WaxFillingRun schema declares no step-program fields (spec §9.3 armWaxFill.stepProgramRunId / experimental): written with strict off.
		await WaxFillingRun.updateOne({ _id: waxRunId }, { $set: { 'armWaxFill.stepProgramRunId': runId, 'armWaxFill.experimental': true } }, { strict: false });
		await StepProgramRun.create({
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
			testMode: settings.testMode,
			skipTipCalError: settings.skipTipCalError,
			cartPosition: settings.cartPosition,
			control: [],
			controlSeq: 0,
			cartOutcomes: Array.from({ length: carts }, (_, k) => ({ cart: k + 1 })),
			current: { ot2: null, arm: null },
			links: { arm: null, bims: null },
			waxRunId,
			startedBy: opRef(user),
			startedAt: now
		});
	} catch (e) {
		await releaseArmMotion(leaseOwner(runId));
		await WaxFillingRun.updateOne({ _id: waxRunId }, { $set: { status: 'aborted', abortReason: 'step program run did not start', runEndTime: new Date() } }).catch(() => null);
		if ((e as { code?: number })?.code === 11000) throw new StepProgramError(409, 'Robot Busy');
		throw e;
	}
	// Two starts raced past the active check: the older run stands.
	const actives = (await StepProgramRun.find({ 'robot._id': robotId, status: { $in: [...ACTIVE_STATUSES] } })
		.sort({ startedAt: 1, _id: 1 })
		.select('_id')
		.lean()) as Doc[];
	if (actives.length > 1 && String(actives[0]._id) !== runId) {
		await endRunInBims(runId, 'failed', 'Another Step Program Run Is Active', user);
		throw new StepProgramError(409, 'Step Program Run Active');
	}
	// A hand-set next tip stays until the run picks a tip up (runner.ts applyTips, 2026-12-09).
	await audit(user, 'step_program.wax_run_create', 'wax_filling_runs', waxRunId, { stepProgramRunId: runId, fluid, carts });
	await audit(user, 'step_program.run_start', RUNS, runId, {
		programId: String(d._id),
		programVersion: d.version ?? 1,
		stamp: d.stamp,
		robotId,
		deviceId,
		tiprackRefilled,
		waxRunId,
		fluid,
		carts,
		scanPresenceOnly: settings.scanPresenceOnly,
		testMode: settings.testMode,
		skipTipCalError: settings.skipTipCalError
	});
	return (await getStepRun(runId))!;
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

export async function getStepRunOptions(): Promise<StepRunOptions> {
	await connectDB();
	return optionsFrom((await ArmWaxFillSettings.findById('default').select('stepRunOptions').lean()) as Doc | null);
}

/** Saves the Run tab's Step Program settings. A Touch Tip or Lift field left out of the form keeps its saved value. */
export async function saveStepRunOptions(user: User, raw: StepRunOptionsInput): Promise<StepRunOptions> {
	const before = await getStepRunOptions();
	const next = cleanStepRunOptions({
		...raw,
		touchTipSpeed: raw.touchTipSpeed === undefined ? before.touchTipSpeed : raw.touchTipSpeed,
		touchTipRadius: raw.touchTipRadius === undefined ? before.touchTipRadius : raw.touchTipRadius,
		liftMode: raw.liftMode === undefined ? before.liftMode : raw.liftMode,
		safeTravelZ: raw.safeTravelZ === undefined ? before.safeTravelZ : raw.safeTravelZ,
		rowsPerTrip: raw.rowsPerTrip === undefined ? before.rowsPerTrip : raw.rowsPerTrip
	});
	if ((Object.keys(next) as (keyof StepRunOptions)[]).some((k) => before[k] !== next[k])) {
		await ArmWaxFillSettings.updateOne({ _id: 'default' }, { $set: { stepRunOptions: next, updatedBy: opRef(user) } }, { upsert: true });
		await audit(user, 'step_program.run_options', 'arm_wax_fill_settings', 'default', { from: before, to: next });
	}
	return next;
}

/** The Run card's Start in Step Program mode: compile from Setup, check, start. */
export async function startStepRunFromSetup(user: User, input: { robotId: string; carts: number; tiprackRefilled: boolean }): Promise<StepRunView> {
	await connectDB();
	const robotId = String(input?.robotId ?? '');
	if (!ROBOT_ID_RE.test(robotId)) throw new StepProgramError(400, 'No Robot Chosen');
	if ((await getRunMode(robotId)) !== 'step-program') throw new StepProgramError(409, 'Run Mode Is Not Step Program');
	if (await stepRunActiveOn(robotId)) throw new StepProgramError(409, 'Step Program Run Active');
	const o = await getStepRunOptions();
	const carts = Number(input?.carts);
	if (!Number.isInteger(carts) || carts < 1 || carts > 24) throw new StepProgramError(400, 'Runs Must Be 1 To 24');
	const options: CompileOptions = {
		carts,
		fluid: 'wax',
		liftMode: o.liftMode,
		...(o.liftMode === 'safeHeight' ? { safeTravelZ: o.safeTravelZ } : {}),
		rowsPerTrip: o.rowsPerTrip,
		finalHome: false,
		chainGrab: true,
		scanSource: 'ot2-scanner',
		lookahead: LOOKAHEAD_DEFAULT,
		...(o.cartCheck === 'prefetched' ? { cartCheck: 'prefetched' as const, cartCheckMaxAgeS: o.cartCheckMaxAgeS } : {}),
		touchTipSpeed: o.touchTipSpeed,
		touchTipRadius: o.touchTipRadius
	};
	const name = `${carts} Cart${carts === 1 ? '' : 's'}`;
	// 2026-12-09: a Next Tip that moved (or could not be read) between the build and the start is
	// never the operator's to fix: the program is built again from the cursor and started.
	for (let attempt = 1; ; attempt++) {
		const program = await compileStepProgram(user, { robotId, name, options });
		if (!program.check.ok) {
			await setStepProgramArchived(user, program._id, true);
			const msgs = (program.check.errors ?? []).map((e) => e.message).filter(Boolean);
			throw new StepProgramError(409, msgs.length ? `Check Failed: ${msgs.slice(0, 3).join(' · ')}${msgs.length > 3 ? ` (+${msgs.length - 3})` : ''}` : 'Check Failed');
		}
		try {
			return await startStepRun(user, { programId: program._id, tiprackRefilled: input?.tiprackRefilled === true });
		} catch (e) {
			await setStepProgramArchived(user, program._id, true).catch(() => null);
			const tipRace = e instanceof StepProgramError && (e.message === TIP_MOVED || e.message === TIP_UNREAD);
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
	if (action !== 'pause' && action !== 'resume' && action !== 'stop' && !/^retryTip:[A-H](?:[1-9]|1[0-2])$/.test(action)) throw new StepProgramError(400, 'Unknown Action');
	await connectDB();
	const run = (await StepProgramRun.findById(runId).select('-programJson').lean()) as Doc | null;
	if (!run) throw new StepProgramError(404, 'Run Not Found');
	if (action === 'stop' && !isTerminal(String(run.status)) && run.status !== 'queued') {
		// A runner silent for minutes cannot act on a stop: end the run here so the robot is not held forever.
		// Checked before the refusals: a runner that died after a first Stop still lets a second Stop end the run.
		const { doc } = await runnerState(String(run.deviceId));
		const last = Math.max(doc?.lastSeenAt ? new Date(doc.lastSeenAt).getTime() : 0, run.lastEventAt ? new Date(run.lastEventAt).getTime() : 0);
		if (Date.now() - last > RUNNER_SILENT_MS) {
			await endRunInBims(String(run._id), 'stopped', 'Stopped In BIMS: Runner Silent', user);
			await audit(user, 'step_program.control', RUNS, String(run._id), { action, seq: null, endedInBims: true, runnerSilent: true });
			return (await getStepRun(runId))!;
		}
	}
	const refusal = controlRefusal(String(run.status), action, run.control ?? []);
	if (refusal) throw new StepProgramError(409, refusal);
	if (action === 'stop' && run.status === 'queued') {
		await endRunInBims(String(run._id), 'stopped', 'Stopped Before The Runner Took It', user);
		await audit(user, 'step_program.control', RUNS, String(run._id), { action, seq: null, endedInBims: true });
		return (await getStepRun(runId))!;
	}
	const seq = (Number(run.controlSeq) || 0) + 1;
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

export async function listStepRuns(robotId: string, limit = 20): Promise<StepRunView[]> {
	await connectDB();
	const n = Math.max(1, Math.min(100, Math.floor(Number(limit) || 20)));
	const rows = (await StepProgramRun.find({ 'robot._id': robotId }).sort({ startedAt: -1 }).limit(n).select('-programJson').lean()) as Doc[];
	return rows.map(runView);
}

/** True while a Step Program run is queued/preflight/running/paused/stopping on this robot (the Protocol mode start guard). */
export async function stepRunActiveOn(robotId: string): Promise<boolean> {
	await connectDB();
	await reapStaleQueued({ 'robot._id': robotId });
	return !!(await StepProgramRun.exists({ 'robot._id': robotId, status: { $in: [...ACTIVE_STATUSES] } }));
}

/**
 * The Protocol mode's guards (startLoop, cancelBlockingRun): is a Step Program
 * run active on this robot, or does an active one own this WaxFillingRun?
 * Read-only on purpose (no reaping, no end effects), so a write fault in the
 * step-program collections can never block the Protocol mode; a read error
 * still throws and the caller refuses (fail safe, spec §14.16).
 */
export async function stepRunGuard(q: { robotId?: string | null; waxRunId?: string | null }): Promise<boolean> {
	const or: Record<string, unknown>[] = [];
	if (q.robotId) or.push({ 'robot._id': q.robotId });
	if (q.waxRunId) or.push({ waxRunId: q.waxRunId });
	if (!or.length) return false;
	await connectDB();
	return !!(await StepProgramRun.exists({ status: { $in: [...ACTIVE_STATUSES] }, $or: or }));
}

/**
 * The Run tab's Recover during a step run (spec §14.19): every active run on the
 * robot is failed in BIMS with "Recover" and the runner is told 'abort' (it stops
 * with no motion, no Safe Stop). The end effects close the wax run and leave its
 * carts as they are; no cart is sorted. The page then force-resets the robot as
 * it always does. Returns the ended run, or null when none was active.
 */
export async function recoverStepRun(user: User, robotId: string): Promise<StepRunView | null> {
	if (!robotId) throw new StepProgramError(400, 'No Robot Chosen');
	await connectDB();
	const actives = (await StepProgramRun.find({ 'robot._id': robotId, status: { $in: [...ACTIVE_STATUSES] } })
		.sort({ startedAt: -1 })
		.select('_id status')
		.lean()) as Doc[];
	let ended: string | null = null;
	for (const a of actives) {
		const id = String(a._id);
		if (await endRunInBims(id, 'failed', 'Recover', user, { control: 'abort', leaveCarts: true })) {
			await audit(user, 'step_program.recover', RUNS, id, { robotId, statusBefore: a.status, leaveCarts: true });
			ended ??= id;
		}
	}
	return ended ? await getStepRun(ended) : null;
}

/**
 * The Run tab's Cancel of the wax run a step run records on (spec §14.20): the
 * step run is stopped the normal way (controlStepRun 'stop': the runner's Safe
 * Stop, or ended in BIMS when the runner is silent). Its carts are sorted by the
 * run's own end effects (ensureFinalized → finalizeWaxRun: filled carts to
 * wax_filled, the rest back to backed) once it lands terminal, after the
 * runner's last events, so no late 'filled' is raced. A Stop already sent is not
 * an error. Refuses when the active step run owns a different wax run.
 */
export async function cancelStepRun(user: User, q: { robotId: string | null; waxRunId: string | null }): Promise<{ stepRun: StepRunView; stopAlreadySent: boolean }> {
	const or: Record<string, unknown>[] = [];
	if (q.waxRunId) or.push({ waxRunId: q.waxRunId });
	if (q.robotId) or.push({ 'robot._id': q.robotId });
	if (!or.length) throw new StepProgramError(400, 'No Run Chosen');
	await connectDB();
	const runs = (await StepProgramRun.find({ status: { $in: [...ACTIVE_STATUSES] }, $or: or })
		.sort({ startedAt: -1 })
		.select('_id waxRunId status')
		.lean()) as Doc[];
	const run = runs.find((r) => q.waxRunId && r.waxRunId === q.waxRunId) ?? runs[0];
	if (!run) throw new StepProgramError(409, 'No Step Program Run Active');
	if (q.waxRunId && run.waxRunId !== q.waxRunId) throw new StepProgramError(409, 'Step Program Run Active');
	const runId = String(run._id);
	let stopAlreadySent = false;
	let view: StepRunView;
	try {
		view = await controlStepRun(user, runId, 'stop');
	} catch (e) {
		if (!(e instanceof StepProgramError && e.status === 409 && e.message === 'Stop Already Sent')) throw e;
		stopAlreadySent = true;
		view = (await getStepRun(runId))!;
	}
	await audit(user, 'step_program.cancel', RUNS, runId, { waxRunId: run.waxRunId ?? null, statusBefore: run.status, stopAlreadySent, status: view.status });
	return { stepRun: view, stopAlreadySent };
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

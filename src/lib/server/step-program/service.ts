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
import type { CheckResult, CompileOptions, RunnerControlAction, RunnerEvent, StepProgram } from '$lib/step-program/types';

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
	cartOutcomes: { cart: number; barcode: string | null; decision: 'fill' | 'skip' | null; outcome: 'filled' | 'skipped' | null }[];
	/** The step each track is on now (from the newest step_start). */
	current: { ot2: { stepId: string; label: string } | null; arm: { stepId: string; label: string } | null };
	/** Last control the operator sent, and whether the runner has acknowledged it. */
	control: { seq: number; action: RunnerControlAction; acked: boolean } | null;
	lastEventAt: string | null;
	eventCount: number;
	links: { arm: boolean | null; bims: boolean | null };
	error: string | null;
	startedBy: string;
	startedAt: string;
	endedAt: string | null;
	waxRunId: string | null;
}

export interface RunModeReadiness {
	mode: RunMode;
	/** Step Program may be switched on. */
	ready: boolean;
	/** Title Case short reasons when not ready: "Runner Not Installed", "Runner Offline", "Robot Busy", "No Checked Step Program". */
	reasons: string[];
	runner: { deviceId: string; lastSeenAt: string; version: string; robotSoftware: string | null; armLink: boolean | null } | null;
	/** "Robot Software Changed" warning text, when the robot's version moved since it was first seen. */
	versionWarning: string | null;
	/** A Step Program run is active on this robot (switching back to Protocol is refused). */
	activeRunId: string | null;
}

// ── Operator side (routes under /manufacturing/cart-mfg/robot-arm) ──────────

export async function listStepPrograms(_robotId?: string, _includeArchived = false): Promise<StepProgramSummary[]> {
	throw new StepProgramError(501, 'Not Implemented');
}
export async function getStepProgram(_id: string): Promise<StepProgramDetail | null> {
	throw new StepProgramError(501, 'Not Implemented');
}
/** Resolve every input from BIMS (spec §5), compile, check, save. */
export async function compileStepProgram(_user: User, _input: { robotId: string; name: string; options: CompileOptions }): Promise<StepProgramDetail> {
	throw new StepProgramError(501, 'Not Implemented');
}
/** Recompile an existing program from today's calibration and settings, keeping its options (a new version, same _id). */
export async function recompileStepProgram(_user: User, _id: string): Promise<StepProgramDetail> {
	throw new StepProgramError(501, 'Not Implemented');
}
export async function editStepValues(_user: User, _id: string, _edits: StepEdit[]): Promise<StepProgramDetail> {
	throw new StepProgramError(501, 'Not Implemented');
}
export async function editStepStructure(_user: User, _id: string, _edit: StepStructureEdit): Promise<StepProgramDetail> {
	throw new StepProgramError(501, 'Not Implemented');
}
export async function setStepProgramArchived(_user: User, _id: string, _archived: boolean): Promise<void> {
	throw new StepProgramError(501, 'Not Implemented');
}

export async function getRunMode(_robotId: string): Promise<RunMode> {
	throw new StepProgramError(501, 'Not Implemented');
}
export async function runModeReadiness(_robotId: string): Promise<RunModeReadiness> {
	throw new StepProgramError(501, 'Not Implemented');
}
/** Refuses 'step-program' unless ready; refuses 'protocol' while a Step Program run is active. */
export async function saveRunMode(_user: User, _robotId: string, _mode: RunMode): Promise<RunModeReadiness> {
	throw new StepProgramError(501, 'Not Implemented');
}

/** Queue a run of a checked program; the robot's runner picks it up. */
export async function startStepRun(_user: User, _input: { programId: string; tiprackRefilled: boolean }): Promise<StepRunView> {
	throw new StepProgramError(501, 'Not Implemented');
}
export async function controlStepRun(_user: User, _runId: string, _action: RunnerControlAction): Promise<StepRunView> {
	throw new StepProgramError(501, 'Not Implemented');
}
export async function getActiveStepRun(_robotId: string): Promise<StepRunView | null> {
	throw new StepProgramError(501, 'Not Implemented');
}
export async function getStepRun(_runId: string): Promise<StepRunView | null> {
	throw new StepProgramError(501, 'Not Implemented');
}
export async function listStepRuns(_robotId: string, _limit = 20): Promise<StepRunView[]> {
	throw new StepProgramError(501, 'Not Implemented');
}
/** True while a Step Program run is queued/preflight/running/paused/stopping on this robot (the Protocol mode start guard). */
export async function stepRunActiveOn(_robotId: string): Promise<boolean> {
	throw new StepProgramError(501, 'Not Implemented');
}

// ── Runner side (routes under /api/agent/step-runner, AGENT_API_KEY) ────────

export interface RunnerAssignment {
	runId: string;
	/** The exact JSON text of the program; the runner hashes these bytes. */
	programJson: string;
	stamp: string;
	/** Credentials-free settings the runner needs for this run. */
	tiprackRefilled: boolean;
	controlSeq: number;
}

export async function runnerAssignment(_deviceId: string, _waitMs: number): Promise<RunnerAssignment | null> {
	throw new StepProgramError(501, 'Not Implemented');
}
/** Store events (dedupe on runId+seq), apply their effects, answer with the newest control. */
export async function runnerEvents(_deviceId: string, _runId: string, _events: RunnerEvent[]): Promise<{ accepted: number; control: { seq: number; action: RunnerControlAction } | null }> {
	throw new StepProgramError(501, 'Not Implemented');
}
export async function runnerControl(_deviceId: string, _runId: string, _afterSeq: number, _waitMs: number): Promise<{ seq: number; action: RunnerControlAction } | null> {
	throw new StepProgramError(501, 'Not Implemented');
}
export async function runnerHeartbeat(_deviceId: string, _body: unknown): Promise<{ ok: true; serverTime: string }> {
	throw new StepProgramError(501, 'Not Implemented');
}
export async function runnerCheckCart(_deviceId: string, _runId: string, _cart: number, _barcode: string): Promise<{ decision: 'fill' | 'skip'; reason: string | null }> {
	throw new StepProgramError(501, 'Not Implemented');
}

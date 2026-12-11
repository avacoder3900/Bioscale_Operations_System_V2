/**
 * The runner side of the wire (STEP-PROGRAM-1 §8, §9.2): assignment and
 * control long-polls, event ingestion and its effects, the heartbeat, and the
 * check-cart decision. Called by /api/agent/step-runner/* (AGENT_API_KEY).
 *
 * Long-polls wait inside the request (≤ 20 s) on a change stream of
 * step_program_runs (run-watch.ts): a waiting call reads once, then again only
 * on a matching change or a 5 s safety tick (2.5 s polling when no stream).
 */
import crypto from 'node:crypto';
import { connectDB, ReagentBatchRecord, RobotArmMove, StepProgramRun, StepProgramRunner, WaxFillingRun } from '$lib/server/db';
import type { RunnerControlAction, RunnerEvent, StepProgram } from '$lib/step-program/types';
import { STEP_RUNNER_USER, auditQuiet, clampWait, isActive, isTerminal, sleep } from './common';
import { assignmentPipeline, controlPipeline, waitOnRuns } from './run-watch';
import { cleanEvents, eventAt, eventRowId, eventToMoveRow } from './events';
import { AttachError, attachCart, cartScanProblem, recordLateFill } from './cart-effects';
import { attachReagentCart, onReagentRun, reagentCartProblem, reagentRepeatReason, recordLateReagentFill } from './reagent-effects';
import { clearManualTip } from '$lib/server/opentrons/tip-cursor';
import { RUNNER_FRESH_MS, ensureFinalized, endRunInBims, reapStaleQueued, renewRunLease } from './runs';
import { isRunnerDeviceId, robotIdForRunnerDevice } from './devices';
import { recordRobotSoftwareVersion, versionFromHealth } from './software-version';
import { StepProgramError, type RunnerAssignment } from './service';
import { prefetchMaxAgeOf } from '$lib/step-program/cart-check';
import { stampMoveRows } from '$lib/server/robot-arm-set';
import { buildCartSnapshot, cleanBasis, flagDisagreement, liveCartVerdict, recheckOf, type CartRecheck } from './prefetch';

const RUN_STATES = new Set(['preflight', 'running', 'paused', 'stopping', 'completed', 'stopped', 'failed']);

type RunDoc = Record<string, any>;

/**
 * The record a run's carts and tips go on: the WaxFillingRun, or for a reagent run (2026-12-10)
 * the ReagentBatchRecord. Accept Any Barcode (scanPresenceOnly) records no cart on either.
 */
const isReagentRun = (run: RunDoc): boolean => run.fluid === 'reagent';
const recordIdOf = (run: RunDoc): string | null => (isReagentRun(run) ? (run.reagentRunId ?? null) : (run.waxRunId ?? null));
export const recordsCartsOf = (run: RunDoc): boolean => (run.fluid === 'wax' || run.fluid === 'reagent') && !run.scanPresenceOnly;

/** Put a fill on the run's record (attachCart / attachReagentCart). Throws AttachError when it may not be filled. */
async function attachFor(run: RunDoc, barcode: string): Promise<void> {
	if (isReagentRun(run)) await attachReagentCart(run as any, String(run.reagentRunId), barcode);
	else await attachCart(STEP_RUNNER_USER, run as any, String(run.waxRunId), barcode);
}

/** The run's record goes from Loading to Running when the runner starts. */
async function markRecordRunning(run: RunDoc, now: Date): Promise<void> {
	if (isReagentRun(run)) {
		if (run.reagentRunId) await ReagentBatchRecord.updateOne({ _id: run.reagentRunId, status: 'Loading' }, { $set: { status: 'Running', runStartTime: now } });
	} else if (run.waxRunId) {
		await WaxFillingRun.updateOne({ _id: run.waxRunId, status: 'Loading' }, { $set: { status: 'Running', runStartTime: now } });
	}
}

function requireDevice(deviceId: string): void {
	if (!isRunnerDeviceId(deviceId)) throw new StepProgramError(400, 'Unknown Device');
}

/** The run, and that it belongs to this device (a run is only ever the device of its robot's). */
async function runForDevice(deviceId: string, runId: string, select?: string): Promise<RunDoc> {
	requireDevice(deviceId);
	if (!runId || typeof runId !== 'string') throw new StepProgramError(400, 'Run Id Required');
	await connectDB();
	const q = StepProgramRun.findById(runId);
	const run = (await (select ? q.select(select) : q).lean()) as RunDoc | null;
	if (!run) throw new StepProgramError(404, 'Run Not Found');
	if (run.deviceId !== deviceId) throw new StepProgramError(403, 'Run Belongs To Another Device');
	return run;
}

// ── assignment ────────────────────────────────────────────────────────────

export async function runnerAssignment(deviceId: string, waitMs: number, signal?: AbortSignal): Promise<RunnerAssignment | null> {
	requireDevice(deviceId);
	await connectDB();
	const deadline = Date.now() + clampWait(waitMs);
	await reapStaleQueued({ deviceId });
	const run = await waitOnRuns<RunDoc>({
		label: 'assignment',
		pipeline: assignmentPipeline(deviceId),
		deadline,
		signal,
		check: async () => {
			// floorHeld: null — the floor server hands out the runs it holds (LOCAL-FIRST-1-C Phase 3).
			const r = (await StepProgramRun.findOne({ deviceId, status: 'queued', floorHeld: null })
				.sort({ createdAt: 1 })
				.select('_id programJson stamp tiprackRefilled controlSeq assignedAt fluid scanPresenceOnly skipTipCalError')
				.lean()) as RunDoc | null;
			return r ? { value: r } : null;
		}
	});
	if (!run) return null;
	if (!run.assignedAt) {
		await StepProgramRun.updateOne({ _id: run._id, assignedAt: null }, { $set: { assignedAt: new Date() } });
		await auditQuiet(STEP_RUNNER_USER, 'step_program.run_assigned', 'step_program_runs', String(run._id), { deviceId });
	}
	const assignment: RunnerAssignment = {
		runId: String(run._id),
		programJson: String(run.programJson),
		stamp: String(run.stamp),
		tiprackRefilled: !!run.tiprackRefilled,
		skipTipCalError: !!run.skipTipCalError,
		controlSeq: Number(run.controlSeq) || 0
	};
	const snapshot = await snapshotFor(run);
	if (snapshot) assignment.cartSnapshot = snapshot;
	return assignment;
}

/**
 * Cart Check Pre-fetched (§14.22): the cart snapshot for a run whose program
 * has a Pre-fetched checkCart; undefined for a Live program. A snapshot that
 * cannot be taken is left out (the runner then asks live), never a refusal.
 */
async function snapshotFor(run: RunDoc) {
	const text = String(run.programJson ?? '');
	if (!text.includes('"prefetch"')) return undefined;
	let maxAgeS: number | null = null;
	try {
		maxAgeS = prefetchMaxAgeOf(JSON.parse(text) as StepProgram);
	} catch {
		return undefined;
	}
	if (maxAgeS == null) return undefined;
	try {
		// Fresh on every hand-out: the runner ages the snapshot from receipt, so an old one must never travel again.
		const snapshot = await buildCartSnapshot(run);
		const takenAt = new Date(snapshot.takenAt);
		// The run's summary and its audit row are the first hand-out's. A queued run handed out
		// again (a lost reply, or a runner that refuses it while it uploads that run's journal)
		// only counts the hand-out; each cart row's basis.snapshotTakenAt says which one it used.
		const first = await StepProgramRun.updateOne(
			{ _id: run._id, cartSnapshot: null },
			{ $set: { cartSnapshot: { takenAt, lastTakenAt: takenAt, handouts: 1, eligible: snapshot.eligible.length, complete: snapshot.complete, maxAgeS } } }
		);
		if (!(first as { modifiedCount?: number }).modifiedCount) {
			await StepProgramRun.updateOne({ _id: run._id }, { $set: { 'cartSnapshot.lastTakenAt': takenAt }, $inc: { 'cartSnapshot.handouts': 1 } });
			return snapshot;
		}
		await auditQuiet(STEP_RUNNER_USER, 'step_program.cart_snapshot', 'step_program_runs', String(run._id), {
			takenAt: snapshot.takenAt,
			eligible: snapshot.eligible.length,
			complete: snapshot.complete,
			recordsCarts: snapshot.recordsCarts,
			maxAgeS
		});
		return snapshot;
	} catch (e) {
		console.error('[step-program] cart snapshot failed:', String(run._id), e instanceof Error ? e.message : e);
		return undefined;
	}
}

// ── control ───────────────────────────────────────────────────────────────

/** The newest control with seq > after, or null. */
export function newestControlAfter(controls: { seq: number; action: RunnerControlAction }[] | undefined, after: number): { seq: number; action: RunnerControlAction } | null {
	let best: { seq: number; action: RunnerControlAction } | null = null;
	for (const c of controls ?? []) {
		const seq = Number(c.seq);
		if (seq > after && (!best || seq > best.seq)) best = { seq, action: c.action };
	}
	return best;
}

export async function runnerControl(
	deviceId: string,
	runId: string,
	afterSeq: number,
	waitMs: number,
	signal?: AbortSignal
): Promise<{ seq: number; action: RunnerControlAction } | null> {
	const after = Number.isFinite(Number(afterSeq)) ? Number(afterSeq) : 0;
	const deadline = Date.now() + clampWait(waitMs);
	// Refusals and the connection before the stream opens (runForDevice repeats them per read).
	requireDevice(deviceId);
	if (!runId || typeof runId !== 'string') throw new StepProgramError(400, 'Run Id Required');
	await connectDB();
	return waitOnRuns<{ seq: number; action: RunnerControlAction } | null>({
		label: 'control',
		pipeline: controlPipeline(String(runId)),
		deadline,
		signal,
		check: async () => {
			const run = await runForDevice(deviceId, runId, 'deviceId status control');
			const c = newestControlAfter(run.control, after);
			if (c) return { value: c };
			if (isTerminal(run.status)) return { value: null };
			return null;
		}
	});
}

// ── events ────────────────────────────────────────────────────────────────

/**
 * Insert the rows; returns the _ids actually inserted (a duplicate _id = an
 * event already stored, whose effects were already applied).
 */
async function insertNewRows(rows: Record<string, unknown>[]): Promise<Set<string>> {
	if (!rows.length) return new Set();
	const ids = rows.map((r) => String(r._id));
	const existing = new Set(((await RobotArmMove.find({ _id: { $in: ids } }).select('_id').lean()) as { _id: string }[]).map((d) => String(d._id)));
	const fresh = rows.filter((r) => !existing.has(String(r._id)));
	if (!fresh.length) return new Set();
	try {
		await RobotArmMove.insertMany(await stampMoveRows(fresh), { ordered: false });
		return new Set(fresh.map((r) => String(r._id)));
	} catch (e: any) {
		const writeErrors: any[] = Array.isArray(e?.writeErrors) ? e.writeErrors : e?.writeErrors ? [e.writeErrors] : [];
		const allDup = e?.code === 11000 || (writeErrors.length > 0 && writeErrors.every((w) => (w.code ?? w.err?.code) === 11000));
		if (!allDup) throw e;
		// A concurrent upload of the same batch stored some of them: those are not ours to apply.
		const failed = new Set<number>(writeErrors.map((w) => Number(w.index ?? w.err?.index)).filter((i) => Number.isInteger(i)));
		if (!failed.size) {
			// Not told which: apply none twice — re-read what is there now and claim nothing that pre-existed it.
			return new Set();
		}
		return new Set(fresh.filter((_, i) => !failed.has(i)).map((r) => String(r._id)));
	}
}

/** Step labels by id, read from the run's own program text (only when a batch needs them). */
function labelsOf(programJson: string): Map<string, string> {
	const out = new Map<string, string>();
	try {
		const p = JSON.parse(programJson) as StepProgram;
		const walk = (steps: unknown[]) => {
			for (const s of steps as any[]) {
				if (s?.id) out.set(String(s.id), String(s.label ?? s.id));
				if (s?.type === 'ifDecision') {
					walk(s.fill ?? []);
					walk(s.skip ?? []);
				}
			}
		};
		walk(p.tracks?.ot2 ?? []);
		walk(p.tracks?.arm ?? []);
		walk(p.safeStop ?? []);
	} catch {
		/* labels fall back to ids */
	}
	return out;
}

const CONTROL_ACK: Record<string, RunnerControlAction> = { paused: 'pause', running: 'resume', stopping: 'stop', stopped: 'stop' };

async function ackControls(runId: string, filter: { action?: RunnerControlAction; uptoSeq?: number }, at: Date): Promise<void> {
	const cond: Record<string, unknown> = { 'c.ackedAt': null };
	if (filter.action) cond['c.action'] = filter.action;
	if (filter.uptoSeq != null) cond['c.seq'] = { $lte: filter.uptoSeq };
	await StepProgramRun.updateOne({ _id: runId }, { $set: { 'control.$[c].ackedAt': at } }, { arrayFilters: [cond] });
}

/**
 * A live status (not terminal) may only replace one the runner reported earlier: runner 0.5.0
 * reports its state on the heartbeat as it happens and uploads the journal at the end, so the
 * journal's older run_state events must never move the run back (stateSeq = the journal seq of
 * the run_state the status came from).
 */
const newerState = (seq: number) => ({ $or: [{ stateSeq: null }, { stateSeq: { $lt: seq } }] });

/** When the run ended: the runner's own time for it (a journal uploaded late), unless that is not plausible. */
function endedAtOf(run: RunDoc, e: RunnerEvent, now: Date): Date {
	const at = eventAt(e, now);
	const started = run.startedAt ? new Date(run.startedAt).getTime() : NaN;
	if (at.getTime() > now.getTime() || (Number.isFinite(started) && at.getTime() < started)) return now;
	return at;
}

/** One run_state event: the run's status (never out of a terminal one), the wax run's Running, the end effects. */
async function applyRunState(run: RunDoc, e: RunnerEvent, now: Date): Promise<void> {
	const state = String(e.detail?.state ?? '');
	if (!RUN_STATES.has(state)) return;
	const runId = String(run._id);
	const controlSeq = Number(e.detail?.controlSeq);
	if (Number.isInteger(controlSeq) && controlSeq > 0) await ackControls(runId, { uptoSeq: controlSeq }, now);
	if (CONTROL_ACK[state]) await ackControls(runId, { action: CONTROL_ACK[state] }, now);
	const terminal = isTerminal(state);
	const reason = (typeof e.detail?.reason === 'string' && e.detail.reason) || e.error || null;
	const set: Record<string, unknown> = { status: state, stateSeq: e.seq, pauseReason: state === 'paused' ? (reason ? String(reason).slice(0, 300) : null) : null };
	if (terminal) {
		set.endedAt = endedAtOf(run, e, now);
		if (state !== 'completed') set.error = reason ?? `Run ${state}`;
	}
	// The terminal event is the journal's last: it always lands (once), whatever the heartbeat reported.
	const filter: Record<string, unknown> = { _id: runId, status: { $nin: ['completed', 'stopped', 'failed'] }, ...(terminal ? {} : newerState(e.seq)) };
	const r = await StepProgramRun.updateOne(filter, { $set: set });
	if (!(r as { modifiedCount?: number }).modifiedCount) return;
	run.status = state;
	if (state === 'running') await markRecordRunning(run, now);
	if (terminal) {
		await auditQuiet(STEP_RUNNER_USER, 'step_program.run_state', 'step_program_runs', runId, { state, reason, seq: e.seq });
		await ensureFinalized(runId);
	} else if (state === 'paused' || state === 'stopping' || state === 'preflight') {
		await auditQuiet(STEP_RUNNER_USER, 'step_program.run_state', 'step_program_runs', runId, { state, reason, seq: e.seq });
	}
}

/** One cart event: barcode / decision / outcome on the run; a fill decision puts the cart on the wax run (wax, not presence-only). */
async function applyCart(run: RunDoc, e: RunnerEvent, now: Date): Promise<void> {
	const d = e.detail ?? {};
	const cart = Number(d.cart);
	if (!Number.isInteger(cart) || cart < 1 || cart > Number(run.carts)) return;
	const i = cart - 1;
	const set: Record<string, unknown> = {};
	const barcode = typeof d.barcode === 'string' ? d.barcode.trim() : null;
	if (barcode !== null) set[`cartOutcomes.${i}.barcode`] = barcode || null;
	if (d.decision === 'fill' || d.decision === 'skip') set[`cartOutcomes.${i}.decision`] = d.decision;
	if (typeof d.reason === 'string' && d.reason) set[`cartOutcomes.${i}.reason`] = d.reason.slice(0, 500);
	if (d.outcome === 'filled' || d.outcome === 'skipped') {
		set[`cartOutcomes.${i}.outcome`] = d.outcome;
		// The event's own time: since runner 0.5.0 the journal lands only at run end, so `now` is the end for every cart.
		const at = new Date(e.at);
		set[`cartOutcomes.${i}.outcomeAt`] = Number.isFinite(at.getTime()) ? at : now;
	}
	const recordsCarts = recordsCartsOf(run);
	const recordId = recordIdOf(run);
	const known = run.cartOutcomes?.[i] ?? {};
	const fillBarcode = barcode || known.barcode || null;
	// §14.22 Cart Check Pre-fetched: a decision the Pi made from the snapshot is re-checked
	// against live data once. A Live step's event has no basis and skips all of this.
	const basis = cleanBasis(d.basis);
	if (basis) set[`cartOutcomes.${i}.basis`] = basis;
	let recheck: CartRecheck | null = null;
	if (basis?.mode === 'prefetched' && (d.decision === 'fill' || d.decision === 'skip') && !known.recheck) {
		// A journal landing after BIMS ended the run is still checked against live cart data, as it
		// would have been had it arrived in time (runner 0.5.0 uploads at the end of the run).
		const asLive = isActive(run.status) ? run : { ...run, status: 'running' };
		recheck = recheckOf(d.decision, await liveCartVerdict(asLive, i, String(barcode ?? known.barcode ?? '')), now);
	}
	if (d.decision === 'fill' && recordsCarts && fillBarcode && recordId && !known.attached) {
		if (recheck && !recheck.agrees) {
			// BIMS would have skipped it (or the run had ended in BIMS): flagged, not recorded. The operator decides.
			set[`cartOutcomes.${i}.reason`] = `Not Recorded: ${recheck.reason ?? 'Live Check Disagrees'}`.slice(0, 500);
		} else if (isActive(run.status)) {
			// Only while the run is active: after its end effects (a run ended in BIMS whose runner
			// uploads its journal later) the wax run is closed, and a cart put on it would be stranded at wax_filling.
			try {
				await attachFor(run, String(fillBarcode));
				set[`cartOutcomes.${i}.attached`] = true;
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				set[`cartOutcomes.${i}.reason`] = `Not Recorded: ${msg}`.slice(0, 500);
				// Live would have skipped it with this reason (runnerCheckCart attaches before it answers fill).
				if (recheck) recheck = { ...recheck, decision: 'skip', reason: msg.slice(0, 500), agrees: false };
				await auditQuiet(STEP_RUNNER_USER, 'step_program.cart_not_recorded', 'step_program_runs', String(run._id), { cart, barcode: fillBarcode, error: msg, attachError: err instanceof AttachError });
			}
		}
	}
	if (recheck) set[`cartOutcomes.${i}.recheck`] = recheck;
	if (d.outcome === 'filled' && !isActive(run.status) && recordsCarts && recordId) {
		await recordLateFilled(run, i, cart, { ...known, ...(barcode ? { barcode } : {}) }, e, set);
	}
	if (!Object.keys(set).length) return;
	await StepProgramRun.updateOne({ _id: run._id }, { $set: set });
	// Keep the in-memory copy current for later events of the same batch.
	run.cartOutcomes = run.cartOutcomes ?? [];
	run.cartOutcomes[i] = { ...known, ...Object.fromEntries(Object.entries(set).map(([k, v]) => [k.split('.').pop()!, v])) };
	if (recheck && !recheck.agrees) {
		const count = run.cartOutcomes.filter((c: RunDoc) => c?.recheck && c.recheck.agrees === false).length;
		await flagDisagreement(run, cart, fillBarcode, d.decision as 'fill' | 'skip', recheck, basis, count);
	}
	if (d.outcome || d.decision) {
		await auditQuiet(STEP_RUNNER_USER, 'step_program.cart', 'step_program_runs', String(run._id), { cart, barcode: fillBarcode, decision: d.decision ?? null, outcome: d.outcome ?? null, seq: e.seq });
	}
}

/**
 * A 'filled' outcome for a run BIMS had already ended and finalized (its journal came late):
 * record the fill on the cart exactly once. The per-cart claim (lateRecordedAt) makes it once
 * even across a re-sent batch or a concurrent upload; appliedThroughSeq already makes each
 * event apply once. The run's status, error and end stay as BIMS set them.
 */
async function recordLateFilled(run: RunDoc, i: number, cart: number, known: RunDoc, e: RunnerEvent, set: Record<string, unknown>): Promise<void> {
	const barcode = typeof known.barcode === 'string' ? known.barcode.trim() : '';
	if (known.decision !== 'fill' || !barcode) return;
	if (known.recheck && known.recheck.agrees === false) return; // flagged: the operator decides, as during a run
	const runId = String(run._id);
	const claimed = await StepProgramRun.updateOne({ _id: runId, [`cartOutcomes.${i}.lateRecordedAt`]: null }, { $set: { [`cartOutcomes.${i}.lateRecordedAt`]: new Date() } });
	if (!(claimed as { modifiedCount?: number }).modifiedCount) return;
	try {
		const r = isReagentRun(run)
			? await recordLateReagentFill(STEP_RUNNER_USER, run as any, String(run.reagentRunId), barcode)
			: await recordLateFill(STEP_RUNNER_USER, run as any, String(run.waxRunId), barcode);
		set[`cartOutcomes.${i}.attached`] = true;
		await auditQuiet(STEP_RUNNER_USER, 'step_program.cart_late_recorded', 'step_program_runs', runId, { cart, barcode, seq: e.seq, runStatus: run.status, advanced: r.advanced });
	} catch (err) {
		if (!(err instanceof AttachError)) {
			// A database error: give the claim back so the runner's retry of the batch records it.
			await StepProgramRun.updateOne({ _id: runId }, { $set: { [`cartOutcomes.${i}.lateRecordedAt`]: null } });
			throw err;
		}
		set[`cartOutcomes.${i}.reason`] = `Not Recorded: ${err.message}`.slice(0, 500);
		await auditQuiet(STEP_RUNNER_USER, 'step_program.cart_not_recorded', 'step_program_runs', runId, { cart, barcode, error: err.message, attachError: true, late: true });
	}
}

/** One tips event: the run record's after-tip, so the Protocol mode's tip cursor stays right (the reagent cursor for a reagent run). */
async function applyTips(run: RunDoc, e: RunnerEvent, now: Date): Promise<void> {
	const next = Number(e.detail?.nextTipIndex);
	const recordId = recordIdOf(run);
	if (!recordId || !Number.isInteger(next) || next < 0 || next > 96) return;
	const hostname = typeof e.detail?.hostname === 'string' ? e.detail.hostname.slice(0, 64) : null;
	const Model = (isReagentRun(run) ? ReagentBatchRecord : WaxFillingRun) as typeof WaxFillingRun;
	await Model.updateOne({ _id: recordId }, { $set: { 'pipetteTipState.after': { nextTipIndex: next, hostname, capturedAt: now } } });
	// A tip was picked up: a hand-set next tip is used now (2026-12-09: kept until this point, so a
	// run stopped before its first pick-up leaves it set).
	const rec = (await Model.findById(recordId).select('robot._id').lean()) as { robot?: { _id?: string } } | null;
	const profile = isReagentRun(run) ? 'reagent' : 'wax';
	if (rec?.robot?._id) await clearManualTip(String(rec.robot._id), profile).catch((err) => console.warn('[step-program] clearManualTip failed', err instanceof Error ? err.message : err));
	await auditQuiet(STEP_RUNNER_USER, 'step_program.tips', isReagentRun(run) ? 'reagent_batch_records' : 'wax_filling_runs', String(recordId), { stepProgramRunId: String(run._id), nextTipIndex: next, used: e.detail?.used ?? null });
}

// ── local (floor helper) controls, runner 0.6.0 ───────────────────────────

const LOCAL_ACTION_RE = /^(?:pause|resume|stop|abort|retryTip:[A-H](?:[1-9]|1[0-2]))$/;

export interface LocalControl {
	seq: number;
	action: RunnerControlAction;
	by: { _id: string | null; username: string | null };
	at: Date | null;
	/** The runner's state when it applied the control. */
	state: string | null;
}

/**
 * The floor helper control a journal note reports (docs/prds/FLOOR-HELPER-CONTRACT.md): the runner
 * journals each local control it applies as a note whose detail.control is {source 'local', seq,
 * action, by {username, _id?}, at?, state}. null for every other note. Its seq is the helper's own
 * counter, never a BIMS control seq.
 */
export function localControlOf(e: RunnerEvent): LocalControl | null {
	if (e.kind !== 'note') return null;
	const c = o(e.detail?.control);
	if (c.source !== 'local') return null;
	const seq = Number(c.seq);
	const action = typeof c.action === 'string' ? c.action : '';
	if (!Number.isInteger(seq) || seq < 1 || !LOCAL_ACTION_RE.test(action)) return null;
	const by = o(c.by);
	let at: Date | null = null;
	if (typeof c.at === 'number' || typeof c.at === 'string') {
		const t = new Date(c.at);
		if (Number.isFinite(t.getTime())) at = t;
	}
	return { seq, action: action as RunnerControlAction, by: { _id: s(by._id, 64), username: s(by.username, 120) }, at, state: s(c.state, 32) };
}

/**
 * One local control from the uploaded journal: kept on the run in localControls (never in
 * `control`, whose seqs the runner long-polls and the acks count) and given the audit row a
 * cloud control gets (step_program.control, by the operator who pressed it). Once per control:
 * the claim on localControlSeq only moves forward, and the runner applies local seqs in order.
 */
async function applyLocalControl(run: RunDoc, e: RunnerEvent, now: Date): Promise<void> {
	const c = localControlOf(e);
	if (!c) return;
	const runId = String(run._id);
	const claimed = await StepProgramRun.updateOne(
		{ _id: runId, $or: [{ localControlSeq: null }, { localControlSeq: { $lt: c.seq } }] },
		{
			$set: { localControlSeq: c.seq },
			$push: { localControls: { seq: c.seq, action: c.action, by: { _id: c.by._id, username: c.by.username }, at: c.at ?? eventAt(e, now), eventSeq: e.seq, recordedAt: now } }
		}
	);
	if (!(claimed as { modifiedCount?: number }).modifiedCount) return;
	const user = { _id: c.by._id ?? 'floor-helper', username: c.by.username ?? 'Floor Helper' };
	await auditQuiet(user, 'step_program.control', 'step_program_runs', runId, {
		action: c.action,
		seq: null,
		localSeq: c.seq,
		source: 'local',
		status: c.state ?? run.status,
		at: (c.at ?? eventAt(e, now)).toISOString(),
		eventSeq: e.seq
	});
}

export async function runnerEvents(
	deviceId: string,
	runId: string,
	rawEvents: unknown
): Promise<{ accepted: number; control: { seq: number; action: RunnerControlAction } | null }> {
	const run = await runForDevice(deviceId, runId, '-programJson');
	const cleaned = cleanEvents(rawEvents);
	if ('error' in cleaned) throw new StepProgramError(400, cleaned.error);
	const now = new Date();
	const rows = cleaned.events.map((e) => eventToMoveRow(run as { _id: string }, e, now));
	const inserted = await insertNewRows(rows);
	const fresh = cleaned.events.filter((e) => inserted.has(eventRowId(String(run._id), e.seq)));

	// Effects are applied by seq, not by "row inserted in this call": the run keeps
	// the highest seq whose effects landed (appliedThroughSeq), so a batch whose
	// effects failed part way (a DB error, a killed function) is applied on the
	// runner's retry even though its rows are already stored. The effects are
	// idempotent (conditional updates), so a concurrent duplicate is harmless.
	const appliedFrom = Number(run.appliedThroughSeq ?? run.lastEventSeq ?? 0) || 0;
	const toApply = cleaned.events.filter((e) => e.seq > appliedFrom).sort((a, b) => a.seq - b.seq);
	// A late journal's cart outcomes for a run BIMS ended are recorded after its end effects,
	// never alongside them: finish those first; still in progress elsewhere → the runner retries.
	if (isTerminal(run.status) && !run.finalizedAt && toApply.some((e) => e.kind === 'cart' && e.detail?.outcome === 'filled')) {
		await ensureFinalized(String(run._id));
		const again = (await StepProgramRun.findById(run._id).select('finalizedAt cartOutcomes').lean()) as RunDoc | null;
		if (!again?.finalizedAt) throw new StepProgramError(503, 'Run End Still Being Recorded');
		run.finalizedAt = again.finalizedAt;
		run.cartOutcomes = again.cartOutcomes;
	}
	let appliedThrough = appliedFrom;
	let failure: unknown = null;

	const set: Record<string, unknown> = { 'links.bims': true };
	let labels: Map<string, string> | null = null;
	let newestAt: Date | null = null;
	try {
		for (const e of toApply) {
			const at = new Date(e.at);
			if (Number.isFinite(at.getTime()) && (!newestAt || at > newestAt)) newestAt = at;
			switch (e.kind) {
				case 'run_state':
					await applyRunState(run, e, now);
					break;
				case 'step_start':
					if (e.track === 'ot2' || e.track === 'arm') {
						labels ??= labelsOf(String(((await StepProgramRun.findById(run._id).select('programJson').lean()) as RunDoc | null)?.programJson ?? ''));
						const stepId = e.stepId ?? '';
						const label = typeof e.detail?.label === 'string' ? e.detail.label : (labels.get(stepId) ?? stepId);
						set[`current.${e.track}`] = { stepId, label, at: Number.isFinite(at.getTime()) ? at : now };
					}
					break;
				case 'cart':
					await applyCart(run, e, now);
					break;
				case 'tips':
					await applyTips(run, e, now);
					break;
				case 'link':
					if (e.detail?.peer === 'arm' || e.detail?.peer === 'bims') set[`links.${e.detail.peer}`] = e.detail.up !== false;
					break;
				case 'note':
					// Runner 0.6.0: a control the operator sent through the floor helper.
					await applyLocalControl(run, e, now);
					break;
			}
			appliedThrough = Math.max(appliedThrough, e.seq);
		}
	} catch (err) {
		failure = err;
	}
	const maxSeq = fresh.reduce((m, e) => Math.max(m, e.seq), 0);
	const update: Record<string, unknown> = { $set: set };
	// $max: the heartbeat (runner 0.5.0) keeps lastEventAt current during the run; a journal uploaded at the end never moves it back.
	const max: Record<string, number | Date> = { appliedThroughSeq: appliedThrough, lastEventAt: newestAt ?? now };
	if (fresh.length) {
		update.$inc = { eventCount: fresh.length };
		max.lastEventSeq = maxSeq;
	}
	update.$max = max;
	// What did land is recorded even when an effect failed; the runner retries the batch for the rest.
	await StepProgramRun.updateOne({ _id: run._id }, update);
	if (failure) throw failure;
	if (isActive(run.status)) await renewRunLease(String(run._id));

	const after = (await StepProgramRun.findById(run._id).select('control status').lean()) as RunDoc | null;
	return { accepted: fresh.length, control: newestControlAfter(after?.control, 0) };
}

// ── heartbeat ─────────────────────────────────────────────────────────────

const s = (v: unknown, max = 120): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const n = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const b = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);
const o = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/**
 * Cart Check Pre-fetched, kept fresh on the heartbeat the runner already sends (2026-12-07): no new
 * request. While a Pre-fetched run that records carts is active, BIMS rebuilds the fillable-cart list
 * at most once per CART_REFRESH_MS (the same indexed query as the hand-out) and answers with it only
 * when it differs from the Pi's (the Pi sends the sha1 of its list). Either way the answer resets the
 * list's age on the Pi, so a long Pause never ages it into per-cart live calls.
 */
export const CART_REFRESH_MS = 60_000;

export interface CartRefresh {
	runId: string;
	takenAt: string;
	hash: string;
	complete: boolean;
	/** Present only when the Pi's list is out of date. */
	eligible?: string[];
}

/** sha1 of the sorted list joined by newlines: the Pi computes the same (cart_check.list_hash). */
export function cartListHash(eligible: string[]): string {
	return crypto.createHash('sha1').update([...eligible].sort().join('\n'), 'utf8').digest('hex');
}

async function cartRefreshFor(run: RunDoc, piHash: string, now: Date): Promise<CartRefresh | undefined> {
	const snap = run.cartSnapshot as Record<string, any> | null | undefined;
	if (!snap || !recordsCartsOf(run)) return undefined;
	const last = new Date(snap.refreshedAt ?? snap.lastTakenAt ?? snap.takenAt ?? 0).getTime();
	if (now.getTime() - last < CART_REFRESH_MS) return undefined;
	// Claim this minute's refresh first, so two heartbeats never both rebuild.
	const claim = await StepProgramRun.updateOne(
		{ _id: run._id, $or: [{ 'cartSnapshot.refreshedAt': null }, { 'cartSnapshot.refreshedAt': { $lte: new Date(now.getTime() - CART_REFRESH_MS) } }] },
		{ $set: { 'cartSnapshot.refreshedAt': now }, $inc: { 'cartSnapshot.refreshes': 1 } }
	);
	if (!(claim as { modifiedCount?: number }).modifiedCount) return undefined;
	const fresh = await buildCartSnapshot(run, now);
	const hash = cartListHash(fresh.eligible);
	const out: CartRefresh = { runId: String(run._id), takenAt: fresh.takenAt, hash, complete: fresh.complete };
	if (hash !== piHash) {
		out.eligible = fresh.eligible;
		await StepProgramRun.updateOne({ _id: run._id }, { $set: { 'cartSnapshot.lastChangedAt': now, 'cartSnapshot.eligible': fresh.eligible.length }, $inc: { 'cartSnapshot.changes': 1 } });
		await auditQuiet(STEP_RUNNER_USER, 'step_program.cart_snapshot_refresh', 'step_program_runs', String(run._id), {
			takenAt: fresh.takenAt,
			eligible: fresh.eligible.length,
			complete: fresh.complete
		});
	}
	return out;
}

const LIVE_STATES = new Set(['preflight', 'running', 'paused', 'stopping']);

/**
 * Runner 0.5.0 uploads a run's journal once the run has ended; while it runs, the heartbeat
 * carries `run` {runId, state, reason, controlSeq, seq, current{ot2, arm}}. What the events
 * did live is done here: the status (never a terminal one: that and the end effects come with
 * the whole journal), the controls it answered, the current steps, links.bims, lastEventAt.
 * Runner 0.6.0 adds localControlSeq (and carts, tips): the floor helper's own control counter.
 * It is never read as a BIMS seq: only controlSeq acks `control`; local controls are recorded
 * from the journal (applyLocalControl).
 */
async function applyHeartbeatRun(run: RunDoc, raw: Record<string, unknown>, now: Date): Promise<void> {
	const runId = String(run._id);
	const state = s(raw.state, 32);
	const reason = s(raw.reason, 300);
	const seq = n(raw.seq);
	const controlSeq = n(raw.controlSeq);
	if (controlSeq !== null && Number.isInteger(controlSeq) && controlSeq > 0) await ackControls(runId, { uptoSeq: controlSeq }, now);
	const set: Record<string, unknown> = { 'links.bims': true, lastEventAt: now };
	const cur = o(raw.current);
	for (const track of ['ot2', 'arm'] as const) {
		const c = o(cur[track]);
		const stepId = s(c.stepId, 200);
		if (!stepId) continue;
		const at = typeof c.at === 'string' ? new Date(c.at) : null;
		set[`current.${track}`] = { stepId, label: s(c.label, 200) ?? stepId, at: at && Number.isFinite(at.getTime()) ? at : now };
	}
	// Still paused: the reason the runner gives now (a heartbeat may carry it before the event does).
	if (state === 'paused' && run.status === 'paused' && reason) set.pauseReason = reason;
	await StepProgramRun.updateOne({ _id: runId }, { $set: set });
	if (!state || !LIVE_STATES.has(state) || state === run.status) return;
	const seqOk = seq !== null && Number.isInteger(seq) && seq > 0;
	const r = await StepProgramRun.updateOne(
		{ _id: runId, status: { $in: [...LIVE_STATES, 'queued'] }, ...(seqOk ? newerState(seq) : {}) },
		{ $set: { status: state, pauseReason: state === 'paused' ? reason : null, ...(seqOk ? { stateSeq: seq } : {}) } }
	);
	if (!(r as { modifiedCount?: number }).modifiedCount) return;
	run.status = state;
	// As a run_state event does: the change itself answers the control that asked for it.
	if (CONTROL_ACK[state]) await ackControls(runId, { action: CONTROL_ACK[state] }, now);
	if (state === 'running') await markRecordRunning(run, now);
	if (state === 'paused' || state === 'stopping' || state === 'preflight') {
		await auditQuiet(STEP_RUNNER_USER, 'step_program.run_state', 'step_program_runs', runId, { state, reason, seq, via: 'heartbeat' });
	}
}

export async function runnerHeartbeat(
	deviceId: string,
	rawBody: unknown
): Promise<{ ok: true; serverTime: string; cartRefresh?: CartRefresh; control?: { runId: string; seq: number; action: RunnerControlAction } }> {
	requireDevice(deviceId);
	const body = o(rawBody);
	const now = new Date();
	await connectDB();
	const robotId = await robotIdForRunnerDevice(deviceId).catch(() => null);
	const robot = o(body.robot);
	const armLink = o(body.armLink);
	const floorLink = o(body.floorLink);
	const runId = s(body.runId, 64);
	const state = s(body.state, 32);
	// Runs whose journal the runner has not finished uploading: never lost, their end is on its way.
	const pendingRunIds = Array.isArray(body.pendingRunIds) ? body.pendingRunIds.map((v) => s(v, 64)).filter((v): v is string => !!v).slice(0, 50) : [];
	await StepProgramRunner.updateOne(
		{ _id: deviceId },
		{
			$set: {
				robotId,
				lastSeenAt: now,
				version: s(body.version, 64),
				robot: { apiVersion: s(robot.api_version, 64), systemVersion: s(robot.system_version, 64), robotSerial: s(robot.robot_serial, 64), name: s(robot.name, 64) },
				armLink: { up: b(armLink.up), rttMs: n(armLink.rttMs), clockOffsetMs: n(armLink.clockOffsetMs) },
				floorLink: { up: b(floorLink.up) },
				state,
				runId
			}
		},
		{ upsert: true }
	);
	// §9.5: the robot's version as the runner read it from GET /health. Never throws.
	await recordRobotSoftwareVersion(robotId, versionFromHealth(robot), now, 'runner');

	// The run the runner is on: keep its lease and its arm link fresh, and its Pre-fetched cart list.
	let cartRefresh: CartRefresh | undefined;
	let control: { runId: string; seq: number; action: RunnerControlAction } | undefined;
	if (runId) {
		const run = (await StepProgramRun.findById(runId).select('_id deviceId status cartSnapshot fluid scanPresenceOnly waxRunId reagentRunId stateSeq control').lean()) as RunDoc | null;
		if (run && run.deviceId === deviceId && isActive(run.status)) {
			const summary = o(body.run);
			if (s(summary.runId, 64) === runId) {
				await applyHeartbeatRun(run, summary, now);
				// The newest operator control, as the events answer carried it before runner 0.5.0.
				const c = newestControlAfter(run.control, 0);
				if (c) control = { runId, ...c };
			}
			await renewRunLease(runId);
			if (typeof armLink.up === 'boolean') await StepProgramRun.updateOne({ _id: runId }, { $set: { 'links.arm': armLink.up } });
			const piHash = s(body.cartsHash, 64);
			if (piHash) cartRefresh = await cartRefreshFor(run, piHash, now).catch((e) => {
				console.error('[step-program] cart refresh failed:', runId, e instanceof Error ? e.message : e);
				return undefined;
			});
		}
	}
	// A runner that says it is idle has no run: a run of this device it was on, silent for a minute, was lost (a reboot mid-run).
	if (!runId && state === 'idle') {
		const cutoff = new Date(now.getTime() - RUNNER_FRESH_MS);
		const lost = (await StepProgramRun.find({
			deviceId,
			_id: { $nin: pendingRunIds },
			status: { $in: ['preflight', 'running', 'paused', 'stopping'] },
			$and: [{ $or: [{ lastEventAt: null }, { lastEventAt: { $lt: cutoff } }] }, { $or: [{ assignedAt: null }, { assignedAt: { $lt: cutoff } }] }]
		})
			.select('_id')
			.lean()) as RunDoc[];
		for (const l of lost) await endRunInBims(String(l._id), 'failed', 'Runner Lost The Run', STEP_RUNNER_USER);
	}
	// End effects that did not land the first time.
	const unfinished = (await StepProgramRun.find({ deviceId, status: { $in: ['completed', 'stopped', 'failed'] }, finalizedAt: null }).select('_id').limit(5).lean()) as RunDoc[];
	for (const u of unfinished) await ensureFinalized(String(u._id));
	return { ok: true, serverTime: now.toISOString(), ...(cartRefresh ? { cartRefresh } : {}), ...(control ? { control } : {}) };
}

// ── check-cart ────────────────────────────────────────────────────────────

/**
 * May cart <cart> be filled? The Protocol mode's rules: an empty read skips;
 * barcode-present-only fills any barcode and records nothing; otherwise
 * cartScanProblem decides, and a fill puts the cart on the wax run right here
 * (as cycleDecide does before it lets the fill go), so a cart the bucket side
 * refuses is skipped instead of filled untracked. The first answer for a cart
 * stands: asking again (a runner retry) gets the same answer.
 */
export async function runnerCheckCart(deviceId: string, runId: string, cartRaw: number, barcodeRaw: string): Promise<{ decision: 'fill' | 'skip'; reason: string | null }> {
	const run = await runForDevice(deviceId, runId, '-programJson');
	if (!isActive(run.status)) throw new StepProgramError(409, 'Run Not Active');
	const cart = Number(cartRaw);
	if (!Number.isInteger(cart) || cart < 1 || cart > Number(run.carts)) throw new StepProgramError(400, 'Cart Out Of Range');
	const i = cart - 1;
	const barcode = typeof barcodeRaw === 'string' ? barcodeRaw.trim().slice(0, 200) : '';
	const prior = run.cartOutcomes?.[i];
	if (prior?.decidedAt) {
		if ((prior.barcode ?? '') === barcode) return { decision: prior.decision, reason: prior.reason ?? null };
		return { decision: 'skip', reason: 'Barcode Changed Since The First Check' };
	}

	const recordsCarts = recordsCartsOf(run);
	let decision: 'fill' | 'skip';
	let reason: string | null = null;
	let attached = false;
	if (!barcode) {
		decision = 'skip';
		reason = 'No Barcode Read';
	} else if (!recordsCarts) {
		decision = 'fill';
	} else {
		// A reagent cart already on this run (a later cart, same barcode) is the repeat skip; the wax
		// cart's own status says so (wax_filling), the reagent cart's does not change until the end.
		const repeat = isReagentRun(run) && run.reagentRunId && (await onReagentRun(String(run.reagentRunId), barcode)) ? reagentRepeatReason(barcode) : null;
		const problem = repeat ?? (isReagentRun(run) ? await reagentCartProblem(barcode) : await cartScanProblem(barcode));
		if (problem) {
			decision = 'skip';
			reason = problem;
		} else {
			try {
				await attachFor(run, barcode);
				decision = 'fill';
				attached = true;
			} catch (e) {
				decision = 'skip';
				reason = e instanceof Error ? e.message : String(e);
			}
		}
	}
	const now = new Date();
	const r = await StepProgramRun.updateOne(
		{ _id: runId, [`cartOutcomes.${i}.decidedAt`]: null },
		{
			$set: {
				[`cartOutcomes.${i}.barcode`]: barcode || null,
				[`cartOutcomes.${i}.decision`]: decision,
				[`cartOutcomes.${i}.reason`]: reason,
				[`cartOutcomes.${i}.decidedAt`]: now,
				...(attached ? { [`cartOutcomes.${i}.attached`]: true } : {})
			}
		}
	);
	if (!(r as { modifiedCount?: number }).modifiedCount) {
		// A concurrent check for the same cart answered first: its answer stands.
		const again = (await StepProgramRun.findById(runId).select('cartOutcomes').lean()) as RunDoc | null;
		const p = again?.cartOutcomes?.[i];
		if (p?.decidedAt && (p.barcode ?? '') === barcode) return { decision: p.decision, reason: p.reason ?? null };
	}
	await auditQuiet(STEP_RUNNER_USER, 'step_program.check_cart', 'step_program_runs', runId, { cart, barcode, decision, reason, attached, recordsCarts });
	return { decision, reason };
}

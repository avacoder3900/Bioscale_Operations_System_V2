/**
 * Step Program run lifecycle on the BIMS side (STEP-PROGRAM-1 §9.2–9.3): the
 * view the Run tab polls, the arm motion lease the run holds, the end effects
 * (carts, wax run, lease) applied once when a run lands terminal, and the reaper
 * for runs a runner never took or lost.
 */
import { connectDB, StepProgramRun, StepProgramRunner } from '$lib/server/db';
import { claimArmMotion, releaseArmMotion, ArmMotionBusy } from '$lib/server/robot-arm-motion';
import { setForRobot, type RobotArmSetLike } from '$lib/server/robot-arm-set';
import { ACTIVE_STATUSES, STEP_RUNNER_USER, auditQuiet, isActive, iso, isTerminal, opRef, type User } from './common';
import { finalizeWaxRun } from './cart-effects';
import { finalizeReagentStepRun } from './reagent-effects';
import type { RunnerControlAction } from '$lib/step-program/types';
import type { StepRunStatus, StepRunView } from './service';
import type { RunWriter } from './run-writer';
// Floor Write API Wave 2 (2026-12-11): on the floor these end effects are the cloud's, never written from here.
import { floorEnabled } from '$lib/server/floor/config';

/** The arm motion lease a run holds (robot-arm-motion.ts): renewed by the runner's heartbeats and events. */
export const LEASE_TTL_MS = 30 * 60_000;
export const leaseOwner = (runId: string) => `step-program:${runId}`;

/** A queued run nobody took within this long is failed (the operator has walked away from Start). */
export const QUEUE_TTL_MS = 5 * 60_000;
/** A runner heartbeat older than this means the runner is offline (Start). */
export const RUNNER_FRESH_MS = 60_000;
/** Stop of a run whose runner has said nothing for this long ends it in BIMS. */
export const RUNNER_SILENT_MS = 5 * 60_000;
const FINALIZE_RETRY_MS = 60_000;

/**
 * The Set whose arm lease a run holds (Robot Arm Sets, 2026-12-10): its robot's
 * Set. A robot in no Set keeps today's 'arm' lease. `robotId` left out: read from the run.
 */
export async function runLeaseSet(runId: string, robotId?: string | null): Promise<RobotArmSetLike | null> {
	if (robotId === undefined) {
		const r = (await StepProgramRun.findById(runId).select('robot._id').lean()) as { robot?: { _id?: unknown } } | null;
		robotId = r?.robot?._id ? String(r.robot._id) : null;
	}
	return setForRobot(robotId);
}

export async function claimRunLease(runId: string, username: string | null, robotId?: string | null, set?: RobotArmSetLike | null): Promise<void> {
	const leaseSet = set !== undefined ? set : await runLeaseSet(runId, robotId);
	await claimArmMotion({ owner: leaseOwner(runId), label: 'Step Program Run', username, ttlMs: LEASE_TTL_MS, set: leaseSet });
}

/**
 * Renew the lease while the run is active. Never throws: the lease is a BIMS-side guard only.
 * The run may end (and its end effects release the lease) while a renew is on its
 * way; the same owner may always re-claim, so a renew landing after that release
 * would hold the arm for another LEASE_TTL_MS. Re-read the status after the claim
 * and give the lease back when the run is no longer active.
 */
export async function renewRunLease(runId: string): Promise<void> {
	try {
		const set = await runLeaseSet(runId);
		await claimRunLease(runId, 'Step Runner', undefined, set);
		const now = (await StepProgramRun.findById(runId).select('status').lean()) as { status?: string } | null;
		if (!now || !isActive(now.status)) await releaseArmMotion(leaseOwner(runId), 0, set);
	} catch (e) {
		if (e instanceof ArmMotionBusy) console.warn(`[step-program] run ${runId}: arm lease held by someone else (${e.message})`);
		else console.warn(`[step-program] run ${runId}: lease renew failed`, e instanceof Error ? e.message : e);
	}
}

type RunDoc = Record<string, any>;

export function runView(d: RunDoc): StepRunView {
	const controls = Array.isArray(d.control) ? d.control : [];
	const last = controls.length ? controls.reduce((a: any, b: any) => (Number(b.seq) > Number(a.seq) ? b : a)) : null;
	const cur = (c: any) => (c?.stepId ? { stepId: String(c.stepId), label: String(c.label ?? c.stepId) } : null);
	return {
		_id: String(d._id),
		programId: String(d.programId),
		programName: String(d.programName ?? ''),
		robot: { _id: String(d.robot?._id ?? ''), name: String(d.robot?.name ?? '') },
		status: d.status as StepRunStatus,
		fluid: d.fluid === 'dry' ? 'dry' : d.fluid === 'reagent' ? 'reagent' : 'wax',
		carts: Number(d.carts) || 0,
		cartOutcomes: (Array.isArray(d.cartOutcomes) ? d.cartOutcomes : []).map((o: any) => ({
			cart: Number(o.cart),
			barcode: o.barcode ?? null,
			decision: o.decision === 'fill' || o.decision === 'skip' ? o.decision : null,
			outcome: o.outcome === 'filled' || o.outcome === 'skipped' ? o.outcome : null,
			...(o.basis?.mode === 'prefetched' ? { decidedOnPi: true } : {}),
			...(o.recheck && o.recheck.agrees === false
				? { checkDisagrees: { decision: o.recheck.decision === 'fill' ? ('fill' as const) : ('skip' as const), reason: o.recheck.reason ?? null } }
				: {})
		})),
		...(Number(d.checkDisagreements) > 0 ? { checkDisagreements: Number(d.checkDisagreements) } : {}),
		current: { ot2: cur(d.current?.ot2), arm: cur(d.current?.arm) },
		control: last ? { seq: Number(last.seq), action: last.action as RunnerControlAction, acked: !!last.ackedAt } : null,
		lastEventAt: iso(d.lastEventAt),
		eventCount: Number(d.eventCount) || 0,
		links: { arm: typeof d.links?.arm === 'boolean' ? d.links.arm : null, bims: typeof d.links?.bims === 'boolean' ? d.links.bims : null },
		error: d.error ?? (d.finalizeError ? `End Not Recorded: ${d.finalizeError}` : null),
		pauseReason: d.status === 'paused' && typeof d.pauseReason === 'string' && d.pauseReason ? d.pauseReason : null,
		startedBy: String(d.startedBy?.username ?? ''),
		startedAt: iso(d.startedAt) ?? '',
		endedAt: iso(d.endedAt),
		waxRunId: d.waxRunId ?? null,
		reagentRunId: d.reagentRunId ?? null,
		waxSourceLot: d.waxSourceLot ?? null
	};
}

/**
 * Apply a terminal run's end effects once: the wax run and its carts
 * (cart-effects finalizeWaxRun), the arm lease released, an audit row. Safe to
 * call again: a finished run is skipped; an attempt that failed is retried
 * after a minute (by the next heartbeat, event batch or Run tab poll).
 */
export async function ensureFinalized(runId: string, user: User = STEP_RUNNER_USER): Promise<void> {
	// On the floor (read-only Atlas) the cloud applies them: on the runner's heartbeats and events (relayed
	// to the cloud), its own Run tab polls, the floor sync, or a runs.* Floor Write API call that ended the run.
	if (floorEnabled()) return;
	await connectDB();
	const now = new Date();
	const run = (await StepProgramRun.findOneAndUpdate(
		{
			_id: runId,
			status: { $in: ['completed', 'stopped', 'failed'] },
			finalizedAt: null,
			$or: [{ finalizeClaimAt: null }, { finalizeClaimAt: { $lt: new Date(now.getTime() - FINALIZE_RETRY_MS) } }]
		},
		{ $set: { finalizeClaimAt: now } },
		{ new: true }
	).lean()) as RunDoc | null;
	if (!run) return;
	try {
		const status = run.status as 'completed' | 'stopped' | 'failed';
		const filledBarcodes = (run.cartOutcomes ?? []).filter((o: any) => o.outcome === 'filled' && o.barcode).map((o: any) => String(o.barcode));
		const wax =
			run.fluid === 'reagent'
				? await finalizeReagentStepRun(user, {
						stepRunId: runId,
						reagentRunId: run.reagentRunId ?? null,
						status,
						recordsCarts: !run.scanPresenceOnly,
						leaveCarts: !!run.leaveCarts,
						filledBarcodes,
						reason: run.error ?? null
					})
				: await finalizeWaxRun(user, {
						stepRunId: runId,
						waxRunId: run.waxRunId ?? null,
						status,
						// Recover (leaveCarts) closes the wax run and leaves its carts as they are, as the robot force-reset does.
						recordsCarts: run.fluid === 'wax' && !run.scanPresenceOnly && !run.leaveCarts,
						filledBarcodes,
						reason: run.error ?? null
					});
		await releaseArmMotion(leaseOwner(runId), 0, await setForRobot(run.robot?._id ? String(run.robot._id) : null));
		await StepProgramRun.updateOne({ _id: runId }, { $set: { finalizedAt: new Date(), finalizeError: null } });
		await auditQuiet(user, 'step_program.run_end', 'step_program_runs', runId, { status, error: run.error ?? null, leaveCarts: !!run.leaveCarts, ...wax });
	} catch (e) {
		const msg = e instanceof Error ? e.message : String(e);
		console.error(`[step-program] run ${runId} end effects failed:`, msg);
		await StepProgramRun.updateOne({ _id: runId }, { $set: { finalizeClaimAt: null, finalizeError: msg.slice(0, 500) } });
		await auditQuiet(user, 'step_program.run_end_failed', 'step_program_runs', runId, { error: msg });
	}
}

/**
 * Move a run to a terminal status from BIMS (not from a runner event) and
 * apply its end effects. Only from an active status; returns false when the
 * run had already moved on.
 *
 * A stop control is queued with it: a runner that already took the run (or
 * comes back after being silent) learns from its control long-poll or its
 * next event answer that the run is over and Safe Stops, instead of moving the
 * robot under a run BIMS has closed and whose arm lease it has released.
 *
 * Recover (spec §14.19) passes `control: 'abort'` and `leaveCarts`: the runner
 * stops with no motion (no Safe Stop), and the end effects leave the carts as they are.
 */
export async function endRunInBims(
	runId: string,
	status: 'stopped' | 'failed',
	reason: string,
	user: User,
	opts: { control?: 'stop' | 'abort'; leaveCarts?: boolean } = {}
): Promise<boolean> {
	const now = new Date();
	const action = opts.control ?? 'stop';
	const set: Record<string, unknown> = { status, error: reason, endedAt: now };
	if (opts.leaveCarts) set.leaveCarts = true;
	// floorHeld: null — a run the floor server holds is ended by the floor, never here (LOCAL-FIRST-1-C Phase 3).
	const ended = (await StepProgramRun.findOneAndUpdate(
		{ _id: runId, status: { $in: [...ACTIVE_STATUSES] }, floorHeld: null },
		{ $set: set, $inc: { controlSeq: 1 } },
		{ new: true }
	)
		.select('controlSeq')
		.lean()) as RunDoc | null;
	if (!ended) return false;
	const seq = Number(ended.controlSeq) || 1;
	await StepProgramRun.updateOne({ _id: runId }, { $push: { control: { seq, action, by: opRef(user), at: now, ackedAt: null } } });
	await auditQuiet(user, 'step_program.run_end_bims', 'step_program_runs', runId, { status, reason, stopSeq: seq, control: action, leaveCarts: !!opts.leaveCarts });
	await ensureFinalized(runId, user);
	return true;
}

/**
 * Fail queued runs no runner took in time (QUEUE_TTL_MS since Start, or since
 * the runner fetched it without ever reporting back), so they stop blocking the
 * robot. `filter` narrows to one robot or one device.
 */
export async function reapStaleQueued(filter: { 'robot._id'?: string; deviceId?: string }, now = new Date()): Promise<number> {
	// On the floor: never written from here. The floor's Start ends a stale run first with runs.finishRun.
	if (floorEnabled()) return 0;
	const stale = await staleQueuedRuns(filter, now);
	let n = 0;
	for (const s of stale) {
		const why = s.assignedAt ? 'Runner Took The Run But Never Started It' : 'Runner Did Not Take The Run';
		if (await endRunInBims(String(s._id), 'failed', why, STEP_RUNNER_USER)) n++;
	}
	return n;
}

/** Queued runs no runner took in time (QUEUE_TTL_MS), read only. */
export async function staleQueuedRuns(filter: { 'robot._id'?: string; deviceId?: string; _id?: string }, now = new Date()): Promise<RunDoc[]> {
	await connectDB();
	const cutoff = new Date(now.getTime() - QUEUE_TTL_MS);
	return (await StepProgramRun.find({
		...filter,
		status: 'queued',
		$or: [{ assignedAt: null, startedAt: { $lt: cutoff } }, { assignedAt: { $lt: cutoff } }]
	})
		.select('_id assignedAt')
		.lean()) as RunDoc[];
}

/** True when a queued run is past QUEUE_TTL_MS (the same test as staleQueuedRuns, on a run in hand). */
export function isStaleQueued(d: RunDoc, now = new Date()): boolean {
	if (d.status !== 'queued') return false;
	const cutoff = now.getTime() - QUEUE_TTL_MS;
	const t = (v: unknown) => (v ? new Date(v as string).getTime() : NaN);
	return d.assignedAt ? t(d.assignedAt) < cutoff : t(d.startedAt) < cutoff;
}

export const staleQueuedReason = (d: RunDoc) => (d.assignedAt ? 'Runner Took The Run But Never Started It' : 'Runner Did Not Take The Run');

// ── Through a RunWriter (Floor Write API Wave 2, 2026-12-11) ────────────────
// The cloud's writer runs the functions above unchanged. The API writer (runs.*
// permissions) does the same changes one record by id inside its transaction:
// the read and the write see the same snapshot, and a concurrent write to the
// run aborts the transaction, which stands in for the filters above.

/** endRunInBims through a writer. */
export async function endRunWith(
	w: RunWriter,
	runId: string,
	status: 'stopped' | 'failed',
	reason: string,
	user: User,
	opts: { control?: 'stop' | 'abort'; leaveCarts?: boolean; now?: Date } = {}
): Promise<boolean> {
	if (!w.transactional) return endRunInBims(runId, status, reason, user, opts);
	const run = await w.find('StepProgramRun', runId);
	if (!run || !isActive(run.status) || run.floorHeld) return false;
	const now = opts.now ?? w.now();
	const action = opts.control ?? 'stop';
	const seq = (Number(run.controlSeq) || 0) + 1;
	const set: Record<string, unknown> = { status, error: reason, endedAt: now, controlSeq: seq };
	if (opts.leaveCarts) set.leaveCarts = true;
	await w.update('StepProgramRun', runId, { $set: set, $push: { control: { seq, action, by: opRef(user), at: now, ackedAt: null } } });
	await w.audit(user, 'step_program.run_end_bims', 'step_program_runs', runId, { status, reason, stopSeq: seq, control: action, leaveCarts: !!opts.leaveCarts });
	await finalizeRunWith(w, runId, user, now);
	return true;
}

export type FinalizeAnswer = { finalized: true } | { finalized: false; reason: string };
/** Why an API writer leaves a run's end to the cloud's own ensureFinalized. */
export const CARTS_NEED_THE_CLOUD = 'Carts Need The Cloud';

/**
 * ensureFinalized through a writer. The API writer applies the ends that change no
 * cart record: the run's own wax or reagent record (its back-reference must name
 * this run), the arm lease, finalizedAt and the audit rows. A run whose carts must be
 * sorted (wax carts to wax_filled or back to backing, reagent carts stamped) is left
 * unfinalized for the cloud's ensureFinalized, which does it with the cloud's own cart
 * code (bucket returns, inventory, reagent stamping) on the runner's next heartbeat or
 * event, or the cloud's Run tab.
 */
export async function finalizeRunWith(w: RunWriter, runId: string, user: User = STEP_RUNNER_USER, now = w.now()): Promise<FinalizeAnswer> {
	if (!w.transactional) {
		await ensureFinalized(runId, user);
		return { finalized: true };
	}
	const run = await w.find('StepProgramRun', runId);
	if (!run) return { finalized: false, reason: 'Run Not Found' };
	if (!isTerminal(run.status)) return { finalized: false, reason: 'Run Not Ended' };
	if (run.finalizedAt) return { finalized: false, reason: 'Already Finalized' };
	const status = run.status as 'completed' | 'stopped' | 'failed';
	const filled = new Set((run.cartOutcomes ?? []).filter((o: any) => o.outcome === 'filled' && o.barcode).map((o: any) => String(o.barcode)));
	let effects: Record<string, unknown>;
	if (run.fluid === 'reagent') {
		const id = run.reagentRunId ? String(run.reagentRunId) : null;
		const rb = id ? await w.find('ReagentBatchRecord', id) : null;
		if (!id || !rb) effects = { reagentRun: null };
		else {
			if (rb.armReagentFill?.stepProgramRunId !== runId) throw new Error(`reagent run ${id} is not run ${runId}'s`);
			const onRun: any[] = rb.cartridgesFilled ?? [];
			const keep = !run.scanPresenceOnly && !run.leaveCarts ? onRun.filter((c) => filled.has(String(c.cartridgeId))) : [];
			if ((status === 'completed' || keep.length > 0) && !rb.finalizedAt) return { finalized: false, reason: CARTS_NEED_THE_CLOUD };
			if (keep.length !== onRun.length) await w.update('ReagentBatchRecord', id, { $set: { cartridgesFilled: keep } });
			const set = { status: 'Aborted', abortReason: run.error || `Step Program run ${status}`, runEndTime: now, robotReleasedAt: rb.robotReleasedAt ?? now };
			await w.update('ReagentBatchRecord', id, { $set: set });
			await w.audit(user, 'step_program.reagent_run_end', 'reagent_batch_records', id, {
				stepProgramRunId: runId,
				status: 'Aborted',
				recorded: keep.length,
				dropped: onRun.length - keep.length,
				leaveCarts: !!run.leaveCarts
			});
			effects = { reagentRun: id, status: 'Aborted', recorded: keep.length, dropped: onRun.length - keep.length };
		}
	} else {
		const id = run.waxRunId ? String(run.waxRunId) : null;
		const wax = id ? await w.find('WaxFillingRun', id) : null;
		if (!id || !wax) effects = { waxRun: null };
		else {
			if (wax.armWaxFill?.stepProgramRunId !== runId) throw new Error(`wax run ${id} is not run ${runId}'s`);
			const recordsCarts = run.fluid === 'wax' && !run.scanPresenceOnly && !run.leaveCarts;
			if (recordsCarts && (wax.cartridgeIds ?? []).length > 0) return { finalized: false, reason: CARTS_NEED_THE_CLOUD };
			const set: Record<string, unknown> =
				status === 'completed'
					? { status: 'completed', robotReleasedAt: now, runEndTime: now, opentronsRunFinalStatus: 'succeeded' }
					: { status: 'aborted', abortReason: run.error || `Step Program run ${status}`, runEndTime: now, opentronsRunFinalStatus: status === 'failed' ? 'failed' : 'stopped' };
			await w.update('WaxFillingRun', id, { $set: set });
			await w.audit(user, 'step_program.wax_run_end', 'wax_filling_runs', id, { stepProgramRunId: runId, ...set, advanced: 0, reverted: 0 });
			effects = { waxRun: id, status: set.status, advanced: 0, reverted: 0 };
		}
	}
	await w.releaseLease(leaseOwner(runId), await setForRobot(run.robot?._id ? String(run.robot._id) : null));
	await w.update('StepProgramRun', runId, { $set: { finalizedAt: now, finalizeError: null } });
	await w.audit(user, 'step_program.run_end', 'step_program_runs', runId, { status, error: run.error ?? null, leaveCarts: !!run.leaveCarts, ...effects });
	return { finalized: true };
}

/** The runner's heartbeat row, and whether it is fresh. */
export async function runnerState(deviceId: string | null, now = new Date()): Promise<{ doc: RunDoc | null; fresh: boolean }> {
	if (!deviceId) return { doc: null, fresh: false };
	await connectDB();
	const doc = (await StepProgramRunner.findById(deviceId).lean()) as RunDoc | null;
	const seen = doc?.lastSeenAt ? new Date(doc.lastSeenAt).getTime() : 0;
	return { doc, fresh: !!doc && now.getTime() - seen <= RUNNER_FRESH_MS };
}

export function isTerminalRun(d: RunDoc | null | undefined): boolean {
	return !!d && isTerminal(d.status);
}

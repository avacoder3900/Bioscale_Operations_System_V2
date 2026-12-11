/**
 * Step runs the floor owns (LOCAL-FIRST-1-C Phase 3, FLOOR_OWNS_RUNS=1).
 *
 * A run made on the floor lives in the local `floor_runs` collection: the same
 * shape as a cloud step_program_runs row (so runView reads it), plus its lease:
 *
 *   lease.epoch        the epoch every change to it carries (1: a run made on the floor)
 *   lease.provisional  true until the cloud has confirmed the lease (made offline)
 *   lease.releasedAt   the floor wrote its release entry (the run ended)
 *   lease.lostAt       the cloud took it back (Reclaim From Floor): it is the cloud's again
 *
 * While the floor holds it, this copy is the only one anybody changes: Pause,
 * Resume and Stop push a control here, the runner's assignment and control are
 * answered from here, its heartbeats and events move the status here. Every
 * change the cloud must know goes into the outbox in the same local transaction,
 * with the lease epoch, and the cloud applies it with its own service functions.
 *
 * Ending: a terminal run_state event, or an end the floor makes itself (Stop
 * before the runner took the run, a silent or lost runner, Recover), writes the
 * release entry after everything else of the run. The cloud gives the scope back
 * to itself only when it reaches that entry.
 */
import type { EventEmitter } from 'node:events';
import { writable, type Doc, type FloorDb } from './db';
import { OUTBOX, addEntry, enqueueEvents, runScope, type Outbox, type OutboxKind } from './outbox';
import { StepProgramError, controlRefusal } from '$lib/server/step-program/service';
import { ACTIVE_STATUSES, isActive, isTerminal, opRef, type User } from '$lib/server/step-program/common';
import { QUEUE_TTL_MS, RUNNER_FRESH_MS, RUNNER_SILENT_MS, runView } from '$lib/server/step-program/runs';
import { newestControlAfter } from '$lib/server/step-program/runner';
import type { RunnerControlAction, RunnerEvent } from '$lib/step-program/types';
import type { StepRunView } from '$lib/server/step-program/service';

export const OWNED = 'floor_runs';
/** The tip the next run starts at, as this floor's runs left it (robot id → {nextTipIndex, at, runId}). */
export const TIP_CURSOR = 'floor_tip_cursor';

export const CONTROL_RE = /^(?:pause|resume|stop|retryTip:[A-H](?:[1-9]|1[0-2]))$/;
const CONTROL_ACK: Record<string, RunnerControlAction> = { paused: 'pause', running: 'resume', stopping: 'stop', stopped: 'stop' };
const LIVE = new Set(['preflight', 'running', 'paused', 'stopping']);
const RUN_STATES = new Set(['preflight', 'running', 'paused', 'stopping', 'completed', 'stopped', 'failed']);

export interface OwnedLease {
	epoch: number;
	provisional: boolean;
	confirmedAt: Date | null;
	releasedAt: Date | null;
	releaseSeq: number | null;
	lostAt: Date | null;
	lostReason: string | null;
}

/** What the owned-run functions need: the local database, the outbox and the bus long-polls wait on. */
export interface OwnedCtx {
	db: FloorDb;
	outbox: Outbox | null;
	bus: EventEmitter;
	floorId: string;
}

export const ownedColl = (db: FloorDb) => writable(db, OWNED);

/** The floor's own copy of a run, or null. */
export async function getOwned(db: FloorDb, runId: string, session?: unknown): Promise<Doc | null> {
	if (!runId) return null;
	return ownedColl(db).findOne({ _id: runId }, session ? { session } : undefined);
}

/** True while the floor holds the run: its lease neither released nor lost. */
export function holds(doc: Doc | null | undefined): doc is Doc {
	return !!doc && !doc.lease?.lostAt && !doc.lease?.releasedAt;
}

/** True when the run is the floor's to answer for (held, or ended and released by the floor; not lost). */
export function ours(doc: Doc | null | undefined): doc is Doc {
	return !!doc && !doc.lease?.lostAt;
}

/** The view the Run page shows, from the floor's copy. */
export function ownedView(doc: Doc): StepRunView {
	return runView(doc);
}

/** The active run the floor holds on this robot, newest first. */
export async function activeOwnedForRobot(db: FloorDb, robotId: string): Promise<Doc | null> {
	const rows = await ownedColl(db)
		.find({ 'robot._id': robotId, status: { $in: [...ACTIVE_STATUSES] }, 'lease.lostAt': null }, { sort: { startedAt: -1 }, limit: 1, projection: { programJson: 0 } })
		.toArray();
	return rows[0] ?? null;
}

const changed = (ctx: OwnedCtx, runId: string) => ctx.bus.emit('change', 'floor_runs', runId);

async function entries(ctx: OwnedCtx, session: unknown, runId: string, epoch: number, list: { kind: OutboxKind; payload: Doc }[], at: Date): Promise<number[]> {
	const seqs: number[] = [];
	for (const e of list) seqs.push(await addEntry(ctx.db, session, { scope: runScope(runId), kind: e.kind, payload: e.payload, epoch, at }));
	return seqs;
}

function woke(ctx: OwnedCtx, runId: string): void {
	ctx.outbox?.added(runScope(runId));
	changed(ctx, runId);
}

export interface EndOpts {
	/** The control queued with the end so a runner that comes back stops: 'stop' (default) or 'abort' (Recover). */
	control?: 'stop' | 'abort';
	leaveCarts?: boolean;
}

/**
 * The floor ends a run it holds (the floor's endRunInBims): the status, a stop
 * control for a runner that comes back, then run_control, run_end and release
 * entries, all in one transaction. False when the run had already moved on.
 */
export async function endOwned(ctx: OwnedCtx, runId: string, status: 'stopped' | 'failed', reason: string, user: User, opts: EndOpts = {}): Promise<boolean> {
	const now = new Date();
	const action = opts.control ?? 'stop';
	const done = await ctx.db.withTransaction(async (session) => {
		const doc = await getOwned(ctx.db, runId, session);
		if (!holds(doc) || !isActive(doc.status)) return false;
		const epoch = Number(doc.lease.epoch);
		const seq = (Number(doc.controlSeq) || 0) + 1;
		const by = opRef(user);
		const control = [...(Array.isArray(doc.control) ? doc.control : []), { seq, action, by, at: now, ackedAt: null }];
		const [, , releaseSeq] = await entries(
			ctx,
			session,
			runId,
			epoch,
			[
				{ kind: 'run_control', payload: { runId, seq, action, by, at: now, status: doc.status } },
				{ kind: 'run_end', payload: { runId, status, reason, control: action, leaveCarts: !!opts.leaveCarts, stopSeq: seq, by, at: now } },
				{ kind: 'release', payload: { runId, status } }
			],
			now
		);
		const set: Doc = { status, error: reason, endedAt: now, controlSeq: seq, control, 'lease.releasedAt': now, 'lease.releaseSeq': releaseSeq };
		if (opts.leaveCarts) set.leaveCarts = true;
		const r = await ownedColl(ctx.db).updateOne({ _id: runId, controlSeq: Number(doc.controlSeq) || 0 }, { $set: set }, { session });
		if (!r.matchedCount && !r.modifiedCount) throw new StepProgramError(409, 'Run Changed, Try Again');
		return true;
	});
	if (done) woke(ctx, runId);
	return done;
}

/**
 * Pause / Resume / Stop / Grab Tip From on a run the floor holds: the cloud's
 * controlStepRun, on the floor's copy. Null when the run is not the floor's
 * (never made here, or taken back by the cloud): the caller uses the cloud.
 * `runnerSeenAt`: the runner's last heartbeat on the floor (ms), for the silent-runner Stop.
 */
export async function controlOwned(ctx: OwnedCtx, user: User, runId: string, action: RunnerControlAction, runnerSeenAt: number | null, extra: Doc = {}): Promise<StepRunView | null> {
	if (!CONTROL_RE.test(action)) throw new StepProgramError(400, 'Unknown Action');
	const doc = await getOwned(ctx.db, runId);
	if (!ours(doc)) return null;
	const view = async () => ownedView((await getOwned(ctx.db, runId))!);
	const status = String(doc.status);
	if (action === 'stop' && !isTerminal(status) && status !== 'queued') {
		const last = Math.max(runnerSeenAt ?? 0, doc.lastEventAt ? new Date(doc.lastEventAt).getTime() : 0);
		if (Date.now() - last > RUNNER_SILENT_MS) {
			await endOwned(ctx, runId, 'stopped', 'Stopped In BIMS: Runner Silent', user);
			return view();
		}
	}
	const refusal = controlRefusal(status, action, doc.control ?? []);
	if (refusal) throw new StepProgramError(409, refusal);
	if (!holds(doc)) throw new StepProgramError(409, 'Run Already Ended');
	if (action === 'stop' && status === 'queued') {
		await endOwned(ctx, runId, 'stopped', 'Stopped Before The Runner Took It', user);
		return view();
	}
	const now = new Date();
	await ctx.db.withTransaction(async (session) => {
		const cur = await getOwned(ctx.db, runId, session);
		if (!holds(cur) || Number(cur.controlSeq) !== Number(doc.controlSeq) || !isActive(cur.status)) throw new StepProgramError(409, 'Run Changed, Try Again');
		const seq = (Number(cur.controlSeq) || 0) + 1;
		const by = opRef(user);
		const control = [...(cur.control ?? []), { seq, action, by, at: now, ackedAt: null }];
		await ownedColl(ctx.db).updateOne({ _id: runId }, { $set: { controlSeq: seq, control } }, { session });
		await entries(ctx, session, runId, Number(cur.lease.epoch), [{ kind: 'run_control', payload: { runId, seq, action, by, at: now, status: cur.status, ...extra } }], now);
	});
	woke(ctx, runId);
	return view();
}

/** Recover on the floor: every active run it holds on the robot is failed with "Recover", abort, carts left as they are. */
export async function recoverOwned(ctx: OwnedCtx, user: User, robotId: string): Promise<StepRunView | null> {
	const rows = await ownedColl(ctx.db).find({ 'robot._id': robotId, status: { $in: [...ACTIVE_STATUSES] }, 'lease.lostAt': null, 'lease.releasedAt': null }, { projection: { _id: 1 } }).toArray();
	let ended: string | null = null;
	for (const r of rows) {
		if (await endOwned(ctx, String(r._id), 'failed', 'Recover', user, { control: 'abort', leaveCarts: true })) ended ??= String(r._id);
	}
	return ended ? ownedView((await getOwned(ctx.db, ended))!) : null;
}

// ── the runner ───────────────────────────────────────────────────────────────

/** The oldest queued run the floor holds for this runner. */
export async function ownedQueued(db: FloorDb, deviceId: string): Promise<Doc | null> {
	const rows = await ownedColl(db).find({ deviceId, status: 'queued', 'lease.lostAt': null, 'lease.releasedAt': null }, { sort: { createdAt: 1 }, limit: 1 }).toArray();
	return rows[0] ?? null;
}

/**
 * Hands a queued run out to its runner: assignedAt the first time (and a
 * run_assigned entry with the cart snapshot's summary), the assignment the
 * cloud's runnerAssignment would give.
 */
export async function handOut(ctx: OwnedCtx, doc: Doc, snapshot: Doc | undefined): Promise<Doc> {
	const runId = String(doc._id);
	if (!doc.assignedAt) {
		const now = new Date();
		const summary = snapshot ? { takenAt: snapshot.takenAt, eligible: Array.isArray(snapshot.eligible) ? snapshot.eligible.length : 0, complete: snapshot.complete !== false, maxAgeS: snapshot.maxAgeS ?? null } : null;
		await ctx.db.withTransaction(async (session) => {
			const cur = await getOwned(ctx.db, runId, session);
			if (!holds(cur) || cur.assignedAt) return;
			await ownedColl(ctx.db).updateOne({ _id: runId }, { $set: { assignedAt: now, ...(summary ? { cartSnapshot: { ...summary, takenAt: new Date(summary.takenAt) } } : {}) } }, { session });
			await entries(ctx, session, runId, Number(cur.lease.epoch), [{ kind: 'run_assigned', payload: { runId, deviceId: cur.deviceId, at: now, cartSnapshot: summary } }], now);
		});
		woke(ctx, runId);
	}
	const out: Doc = {
		runId,
		programJson: String(doc.programJson),
		stamp: String(doc.stamp),
		tiprackRefilled: !!doc.tiprackRefilled,
		skipTipCalError: !!doc.skipTipCalError,
		controlSeq: Number(doc.controlSeq) || 0
	};
	if (snapshot) {
		const { maxAgeS: _m, ...snap } = snapshot;
		out.cartSnapshot = snap;
	}
	return out;
}

const s = (v: unknown, max = 120): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const n = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const o = (v: unknown): Doc => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Doc) : {});

function ackAll(control: Doc[], filter: { action?: string; uptoSeq?: number }, at: Date): Doc[] {
	return control.map((c) => {
		if (c.ackedAt) return c;
		if (filter.action && c.action !== filter.action) return c;
		if (filter.uptoSeq != null && Number(c.seq) > filter.uptoSeq) return c;
		return { ...c, ackedAt: at };
	});
}

/**
 * What a batch of runner events does to the floor's copy (the cloud's runnerEvents
 * effects that the Run page shows): status, acked controls, current steps, links,
 * cart rows, the tip the next run starts at. Pure. Cart attaches and the wax run
 * are the cloud's: they happen when the outbox delivers the events.
 */
export function eventsUpdate(doc: Doc, events: RunnerEvent[], now: Date): { set: Doc; terminal: boolean; tip: { nextTipIndex: number; at: Date } | null } {
	let status = String(doc.status);
	let stateSeq = n(doc.stateSeq);
	let control: Doc[] = Array.isArray(doc.control) ? doc.control.map((c: Doc) => ({ ...c })) : [];
	const outcomes: Doc[] = Array.from({ length: Number(doc.carts) || 0 }, (_, k) => ({ cart: k + 1, ...(o(doc.cartOutcomes?.[k])) }));
	const set: Doc = { 'links.bims': true };
	let terminal = false;
	let tip: { nextTipIndex: number; at: Date } | null = null;
	let newest: Date | null = null;
	let appliedThrough = Number(doc.appliedThroughSeq) || 0;
	for (const e of [...events].sort((a, b) => a.seq - b.seq)) {
		const at = new Date(e.at);
		const atOk = Number.isFinite(at.getTime());
		if (atOk && (!newest || at > newest)) newest = at;
		appliedThrough = Math.max(appliedThrough, e.seq);
		const d = o(e.detail);
		if (e.kind === 'run_state') {
			const state = String(d.state ?? '');
			if (!RUN_STATES.has(state) || isTerminal(status)) continue;
			const cs = Number(d.controlSeq);
			if (Number.isInteger(cs) && cs > 0) control = ackAll(control, { uptoSeq: cs }, now);
			if (CONTROL_ACK[state]) control = ackAll(control, { action: CONTROL_ACK[state] }, now);
			const isEnd = isTerminal(state);
			if (!isEnd && stateSeq !== null && stateSeq >= e.seq) continue;
			const reason = (typeof d.reason === 'string' && d.reason) || e.error || null;
			status = state;
			stateSeq = e.seq;
			set.pauseReason = state === 'paused' && reason ? String(reason).slice(0, 300) : null;
			if (isEnd) {
				terminal = true;
				set.endedAt = atOk && at.getTime() <= now.getTime() ? at : now;
				if (state !== 'completed') set.error = reason ?? `Run ${state}`;
			}
		} else if (e.kind === 'step_start' && (e.track === 'ot2' || e.track === 'arm')) {
			const stepId = e.stepId ?? '';
			set[`current.${e.track}`] = { stepId, label: typeof d.label === 'string' ? d.label : stepId, at: atOk ? at : now };
		} else if (e.kind === 'cart') {
			const cart = Number(d.cart);
			if (!Number.isInteger(cart) || cart < 1 || cart > outcomes.length) continue;
			const row = outcomes[cart - 1];
			if (typeof d.barcode === 'string') row.barcode = d.barcode.trim() || null;
			if (d.decision === 'fill' || d.decision === 'skip') row.decision = d.decision;
			if (typeof d.reason === 'string' && d.reason) row.reason = d.reason.slice(0, 500);
			if (d.outcome === 'filled' || d.outcome === 'skipped') {
				row.outcome = d.outcome;
				row.outcomeAt = atOk ? at : now;
			}
			if (d.basis && typeof d.basis === 'object') row.basis = d.basis;
		} else if (e.kind === 'tips') {
			const next = Number(d.nextTipIndex);
			if (Number.isInteger(next) && next >= 0 && next <= 96) tip = { nextTipIndex: next, at: atOk ? at : now };
		} else if (e.kind === 'link' && (d.peer === 'arm' || d.peer === 'bims')) {
			set[`links.${d.peer}`] = d.up !== false;
		}
	}
	set.status = status;
	set.stateSeq = stateSeq;
	set.control = control;
	set.cartOutcomes = outcomes;
	set.appliedThroughSeq = appliedThrough;
	const last = doc.lastEventAt ? new Date(doc.lastEventAt) : null;
	set.lastEventAt = newest && (!last || newest > last) ? newest : (last ?? now);
	set.eventCount = (Number(doc.eventCount) || 0) + events.length;
	return { set, terminal, tip };
}

/**
 * A runner's event batch for a run the floor holds: into the outbox with the
 * lease epoch, the floor's copy moved on, the tip cursor kept, and on the
 * terminal event the release entry, all in one transaction. Null when the floor
 * does not hold the run (the caller sends it the Phase 2 way, epoch 0: the
 * runner's journal is facts the cloud dedupes by run and seq).
 */
export async function recordOwnedEvents(ctx: OwnedCtx, deviceId: string, runId: string, events: RunnerEvent[]): Promise<{ accepted: number; control: { seq: number; action: RunnerControlAction } | null } | null> {
	const doc = await getOwned(ctx.db, runId);
	if (!holds(doc) || doc.deviceId !== deviceId) return null;
	const now = new Date();
	const epoch = Number(doc.lease.epoch);
	let released = false;
	const r = await enqueueEvents(ctx.db, deviceId, runId, events, now, {
		epoch,
		after: async (session, fresh) => {
			const cur = await getOwned(ctx.db, runId, session);
			if (!holds(cur)) return;
			const u = eventsUpdate(cur, fresh as RunnerEvent[], now);
			if (u.tip) {
				await writable(ctx.db, TIP_CURSOR).updateOne(
					{ _id: String(cur.robot?._id ?? '') },
					{ $set: { nextTipIndex: u.tip.nextTipIndex, at: u.tip.at, runId } },
					{ upsert: true, session }
				);
			}
			if (u.terminal) {
				const seq = await addEntry(ctx.db, session, { scope: runScope(runId), kind: 'release', payload: { runId, status: u.set.status }, epoch, at: now });
				u.set['lease.releasedAt'] = now;
				u.set['lease.releaseSeq'] = seq;
				released = true;
			}
			await ownedColl(ctx.db).updateOne({ _id: runId }, { $set: u.set }, { session });
		}
	});
	if (r.seq !== null) woke(ctx, runId);
	if (released) changed(ctx, runId);
	const after = await getOwned(ctx.db, runId);
	return { accepted: r.fresh, control: newestControlAfter(after?.control, 0) };
}

/**
 * The runner's heartbeat for a run the floor holds (the cloud's applyHeartbeatRun,
 * on the floor's copy): live status (never a terminal one), acked controls,
 * current steps, links. Returns the newest control for the runner, or undefined.
 * No outbox entry: the heartbeat summary goes to the cloud as it does in Phase 2.
 */
export async function ownedHeartbeat(ctx: OwnedCtx, deviceId: string, body: Doc, now = new Date()): Promise<{ runId: string; seq: number; action: RunnerControlAction } | undefined> {
	const runId = s(body.runId, 64);
	if (!runId) return undefined;
	const doc = await getOwned(ctx.db, runId);
	if (!holds(doc) || doc.deviceId !== deviceId || !isActive(doc.status)) return undefined;
	const summary = o(body.run);
	const set: Doc = { 'links.bims': true, lastEventAt: now };
	if (typeof o(body.armLink).up === 'boolean') set['links.arm'] = o(body.armLink).up;
	if (s(summary.runId, 64) === runId) {
		let control: Doc[] = Array.isArray(doc.control) ? doc.control : [];
		const cs = n(summary.controlSeq);
		if (cs !== null && Number.isInteger(cs) && cs > 0) control = ackAll(control, { uptoSeq: cs }, now);
		const cur = o(summary.current);
		for (const track of ['ot2', 'arm'] as const) {
			const c = o(cur[track]);
			const stepId = s(c.stepId, 200);
			if (stepId) set[`current.${track}`] = { stepId, label: s(c.label, 200) ?? stepId, at: now };
		}
		const state = s(summary.state, 32);
		const reason = s(summary.reason, 300);
		const seq = n(summary.seq);
		if (state && LIVE.has(state) && state !== doc.status && (doc.stateSeq == null || seq === null || seq > Number(doc.stateSeq))) {
			set.status = state;
			set.pauseReason = state === 'paused' ? reason : null;
			if (seq !== null) set.stateSeq = seq;
			if (CONTROL_ACK[state]) control = ackAll(control, { action: CONTROL_ACK[state] }, now);
		} else if (state === 'paused' && doc.status === 'paused' && reason) {
			set.pauseReason = reason;
		}
		set.control = control;
	}
	await ownedColl(ctx.db).updateOne({ _id: runId, 'lease.releasedAt': null }, { $set: set });
	changed(ctx, runId);
	const c = newestControlAfter(doc.control, 0);
	return c ? { runId, ...c } : undefined;
}

const RUNNER_USER: User = { _id: 'step-runner', username: 'Step Runner' };

/**
 * The cloud's reaper and lost-run rule, on the floor's runs: a queued run no
 * runner took within QUEUE_TTL_MS is failed; with `idle` (the runner says it is
 * idle and on no run) a live run of this device silent for a minute is lost.
 */
export async function reapOwned(ctx: OwnedCtx, deviceId: string, idle: { pendingRunIds: string[] } | null, now = new Date()): Promise<number> {
	let n = 0;
	const queueCut = new Date(now.getTime() - QUEUE_TTL_MS);
	const queued = await ownedColl(ctx.db).find({ deviceId, status: 'queued', 'lease.lostAt': null, 'lease.releasedAt': null }, { projection: { _id: 1, assignedAt: 1, startedAt: 1 } }).toArray();
	for (const q of queued) {
		const from = q.assignedAt ? new Date(q.assignedAt) : new Date(q.startedAt);
		if (from >= queueCut) continue;
		const why = q.assignedAt ? 'Runner Took The Run But Never Started It' : 'Runner Did Not Take The Run';
		if (await endOwned(ctx, String(q._id), 'failed', why, RUNNER_USER)) n++;
	}
	if (idle) {
		const cut = new Date(now.getTime() - RUNNER_FRESH_MS);
		const live = await ownedColl(ctx.db).find({ deviceId, status: { $in: [...LIVE] }, 'lease.lostAt': null, 'lease.releasedAt': null }, { projection: { _id: 1, lastEventAt: 1, assignedAt: 1 } }).toArray();
		for (const l of live) {
			if (idle.pendingRunIds.includes(String(l._id))) continue;
			const seen = Math.max(l.lastEventAt ? new Date(l.lastEventAt).getTime() : 0, l.assignedAt ? new Date(l.assignedAt).getTime() : 0);
			if (seen >= cut.getTime()) continue;
			if (await endOwned(ctx, String(l._id), 'failed', 'Runner Lost The Run', RUNNER_USER)) n++;
		}
	}
	return n;
}

// ── the lease, as the cloud answers ─────────────────────────────────────────

/** The cloud applied the run's run_created: the lease is no longer provisional. */
export async function confirmLease(ctx: OwnedCtx, runId: string, at = new Date()): Promise<void> {
	await ownedColl(ctx.db).updateOne({ _id: runId, 'lease.provisional': true }, { $set: { 'lease.provisional': false, 'lease.confirmedAt': at } });
	changed(ctx, runId);
}

/**
 * The cloud took the run back (Reclaim From Floor, or an epoch the floor no longer
 * holds). The floor stops answering for it; its runner facts not yet in the cloud
 * (events, cart checks) go again the Phase 2 way, epoch 0, which the cloud applies
 * to a run it owns. Its other entries stay parked for review and stop blocking.
 */
export async function leaseLost(ctx: OwnedCtx, runId: string, reason: string, at = new Date()): Promise<boolean> {
	const doc = await getOwned(ctx.db, runId);
	if (!doc || doc.lease?.lostAt) return false;
	const scope = runScope(runId);
	const box = writable(ctx.db, OUTBOX);
	await ctx.db.withTransaction(async (session) => {
		await ownedColl(ctx.db).updateOne({ _id: runId }, { $set: { 'lease.lostAt': at, 'lease.lostReason': reason.slice(0, 200) } }, { session });
		const facts = await box.find({ scope, kind: { $in: ['runner_events', 'cart_check'] }, status: { $in: ['pending', 'parked'] } }, { projection: { _id: 1 }, session }).toArray();
		for (const f of facts) {
			await box.updateOne({ _id: f._id }, { $set: { epoch: 0, status: 'pending', blocksScope: false, tries: 0, nextTryAt: null, requeuedAt: at } }, { session });
		}
		const parked = await box.find({ scope, status: 'parked', blocksScope: true }, { projection: { _id: 1 }, session }).toArray();
		for (const p of parked) await box.updateOne({ _id: p._id }, { $set: { blocksScope: false } }, { session });
	});
	console.warn(`[floor] run ${runId} taken back by the cloud: ${reason}`);
	await ctx.outbox?.refreshPending().catch(() => {});
	woke(ctx, runId);
	return true;
}

/** The floor's leases for the status route. */
export async function leaseSummary(db: FloorDb): Promise<{ held: Doc[]; provisional: number; lost: Doc[] }> {
	const proj = { _id: 1, status: 1, deviceId: 1, lease: 1, startedAt: 1 };
	const held = await ownedColl(db).find({ 'lease.lostAt': null, 'lease.releasedAt': null }, { projection: proj, sort: { startedAt: -1 }, limit: 50 }).toArray();
	const lost = await ownedColl(db).find({ 'lease.lostAt': { $ne: null } }, { projection: proj, sort: { startedAt: -1 }, limit: 20 }).toArray();
	return { held, provisional: held.filter((d) => d.lease?.provisional).length, lost };
}

/**
 * The cloud applies a floor's outbox (LOCAL-FIRST-1-C, "Up: The Outbox", Phase 3):
 * POST /api/agent/floor/sync {floorId, entries[]}. Runs on Vercel.
 *
 * Each entry {seq, at, scope, epoch, kind, payload, schemaVersion} is applied in
 * seq order with the cloud's own service functions:
 *
 *   run_created   the run made on the floor: its Step Program, wax run and run rows, by their floor ids
 *   run_assigned  the runner took it (assignedAt, the cart snapshot summary)
 *   run_control   a Pause / Resume / Stop / Grab Tip From made on the floor, by its floor seq
 *   runner_events runnerEvents (the step runner route's own function)
 *   cart_check    runnerCheckCart (the same), the floor's decision kept beside it
 *   run_end       a run the floor ended itself (Stop before the runner took it, a silent or lost runner,
 *                 Recover): the status, then ensureFinalized's end effects
 *   release       the scope back to the cloud
 *   request_done  an office request the floor applied
 *
 * Every entry of a leased scope passes the epoch check first. One that fails it,
 * or one of an unknown kind or schema version, is parked in floor_parked_entries
 * for review and answered 'parked': never applied. A database error answers 503
 * and the floor sends the entry again; every apply is safe twice.
 */
import {
	AuditLog,
	FloorParkedEntry,
	FloorRequest,
	FloorSyncState,
	StepProgram,
	StepProgramRun,
	WaxFillingRun,
	connectDB,
	generateId
} from '$lib/server/db';
import { StepProgramError, runnerCheckCart, runnerEvents } from '$lib/server/step-program/service';
import { ACTIVE_STATUSES, type User } from '$lib/server/step-program/common';
import { claimRunLease, ensureFinalized } from '$lib/server/step-program/runs';
import { ArmMotionBusy } from '$lib/server/robot-arm-motion';
import { floorOwner, floorUser, isSameRelease, leaseForEntry, markRunHeld, releaseLease, runIdOfScope } from './cloud-leases';
import { FloorLease } from '$lib/server/db';

export const SYNC_SCHEMA_VERSION = 1;
const KINDS = new Set(['run_created', 'run_assigned', 'run_control', 'runner_events', 'cart_check', 'run_end', 'release', 'request_done']);
const CONTROL_RE = /^(?:pause|resume|stop|abort|retryTip:[A-H](?:[1-9]|1[0-2]))$/;

type Doc = Record<string, any>;

export interface WireEntry {
	seq: number;
	at?: string | Date;
	scope: string;
	epoch: number;
	kind: string;
	payload: Doc;
	schemaVersion: number;
}

export type EntryResult =
	| { seq: number; status: 'applied'; result?: Doc }
	| { seq: number; status: 'parked'; reason: string; lease: { owner: string; epoch: number } | null };

/** A refusal that sending again will not change: the entry is parked. */
class Park extends Error {
	constructor(
		public reason: string,
		public lease: { owner: string; epoch: number } | null = null
	) {
		super(reason);
	}
}

const dateOr = (v: unknown, fallback: Date): Date => {
	const t = v ? new Date(v as string) : null;
	return t && Number.isFinite(t.getTime()) ? t : fallback;
};

/** A StepProgramError meant for the runner (4xx other than 408 / 429) is permanent; anything else is retried. */
function asPark(e: unknown): Park | null {
	if (e instanceof Park) return e;
	if (e instanceof StepProgramError && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429) return new Park(e.message);
	return null;
}

const userOf = (v: unknown, floorId: string): User => {
	const u = (v && typeof v === 'object' ? v : {}) as Doc;
	return typeof u._id === 'string' && typeof u.username === 'string' ? { _id: u._id.slice(0, 64), username: u.username.slice(0, 120) } : floorUser(floorId);
};

async function auditFloor(user: User, floorId: string, action: string, tableName: string, recordId: string, data: Doc, floorAt: Date): Promise<void> {
	try {
		await AuditLog.create({
			_id: generateId(),
			tableName,
			recordId,
			action,
			newData: { ...data, userId: user._id, origin: floorOwner(floorId), floorAt: floorAt.toISOString() },
			changedAt: new Date(),
			changedBy: user.username
		});
	} catch (e) {
		console.error('[floor sync] audit failed:', action, recordId, e instanceof Error ? e.message : e);
	}
}

async function exists(model: { findById(id: string): { select(s: string): { lean(): Promise<unknown> } } }, id: string): Promise<boolean> {
	return !!(await model.findById(id).select('_id').lean());
}

// ── kinds ───────────────────────────────────────────────────────────────────

async function applyRunCreated(floorId: string, e: WireEntry, runId: string): Promise<Doc> {
	const p = e.payload ?? {};
	const run = (p.run ?? {}) as Doc;
	const program = (p.program ?? {}) as Doc;
	const waxRun = (p.waxRun ?? null) as Doc | null;
	if (String(run._id) !== runId) throw new Park('Run Id Does Not Match Its Scope');
	if (typeof p.programJson !== 'string' || !p.programJson) throw new Park('Program Text Missing');
	if (run.fluid !== 'wax') throw new Park('Only Wax Runs Are Made On The Floor');
	const at = dateOr(e.at, new Date());
	const user = userOf(run.startedBy, floorId);
	const fresh = { program: false, waxRun: false, run: false };
	if (program._id && !(await exists(StepProgram, String(program._id)))) {
		try {
			await StepProgram.create({ ...program, programJson: p.programJson });
			fresh.program = true;
		} catch (err) {
			if ((err as { code?: number })?.code !== 11000) throw err;
		}
	}
	if (waxRun?._id && !(await exists(WaxFillingRun, String(waxRun._id)))) {
		try {
			await WaxFillingRun.create(waxRun);
			fresh.waxRun = true;
		} catch (err) {
			if ((err as { code?: number })?.code !== 11000) throw err;
		}
		// The WaxFillingRun schema declares no step-program fields: written with strict off, as startStepRun does.
		await WaxFillingRun.updateOne({ _id: waxRun._id }, { $set: { 'armWaxFill.stepProgramRunId': runId, 'armWaxFill.experimental': true, 'armWaxFill.madeOnFloor': floorId } }, { strict: false });
	}
	const held = { owner: floorOwner(floorId), floorId, epoch: e.epoch, at: new Date() };
	if (!(await exists(StepProgramRun, runId))) {
		try {
			await StepProgramRun.create({ ...run, programJson: p.programJson, floorHeld: held });
			fresh.run = true;
		} catch (err) {
			if ((err as { code?: number })?.code !== 11000) throw err;
		}
	}
	await markRunHeld(runId, floorId, e.epoch);
	if (fresh.run) {
		// The cloud's arm motion guard, as a Start in the cloud claims it; released by the end effects.
		try {
			await claimRunLease(runId, user.username, String(run.robot?._id ?? '') || null);
		} catch (err) {
			if (!(err instanceof ArmMotionBusy)) console.warn('[floor sync] arm lease claim failed:', runId, err instanceof Error ? err.message : err);
		}
		if (fresh.program) await auditFloor(user, floorId, 'step_program.compile', 'step_programs', String(program._id), { name: program.name, robotId: String(program.robot?._id ?? ''), options: program.options, stamp: program.stamp, checkOk: program.check?.ok === true, madeOnFloor: true }, at);
		if (fresh.waxRun) await auditFloor(user, floorId, 'step_program.wax_run_create', 'wax_filling_runs', String(waxRun!._id), { stepProgramRunId: runId, fluid: 'wax', carts: run.carts, waxSourceLot: run.waxSourceLot ?? null }, at);
		await auditFloor(user, floorId, 'step_program.run_start', 'step_program_runs', runId, {
			programId: run.programId,
			stamp: run.stamp,
			robotId: String(run.robot?._id ?? ''),
			deviceId: run.deviceId,
			tiprackRefilled: !!run.tiprackRefilled,
			waxRunId: run.waxRunId ?? null,
			fluid: run.fluid,
			carts: run.carts,
			provisional: !!p.provisional,
			epoch: e.epoch
		}, at);
	}
	return { created: fresh.run };
}

async function applyRunAssigned(floorId: string, e: WireEntry, runId: string): Promise<Doc> {
	const p = e.payload ?? {};
	const at = dateOr(p.at ?? e.at, new Date());
	const r = await StepProgramRun.updateOne({ _id: runId, assignedAt: null }, { $set: { assignedAt: at } });
	const snap = p.cartSnapshot as Doc | null | undefined;
	if (snap && typeof snap === 'object') {
		const takenAt = dateOr(snap.takenAt, at);
		await StepProgramRun.updateOne({ _id: runId, cartSnapshot: null }, { $set: { cartSnapshot: { takenAt, lastTakenAt: takenAt, handouts: 1, eligible: Number(snap.eligible) || 0, complete: snap.complete !== false, maxAgeS: Number(snap.maxAgeS) || null } } });
	}
	if ((r as { modifiedCount?: number }).modifiedCount) await auditFloor(floorUser(floorId), floorId, 'step_program.run_assigned', 'step_program_runs', runId, { deviceId: p.deviceId ?? null }, at);
	return {};
}

async function applyRunControl(floorId: string, e: WireEntry, runId: string): Promise<Doc> {
	const p = e.payload ?? {};
	const seq = Number(p.seq);
	const action = String(p.action ?? '');
	if (!Number.isInteger(seq) || seq < 1 || !CONTROL_RE.test(action)) throw new Park('Control Unreadable');
	const at = dateOr(p.at, dateOr(e.at, new Date()));
	const user = userOf(p.by, floorId);
	// Floor controls arrive in seq order and no one else controls a held run: newer than the newest is new.
	const r = await StepProgramRun.updateOne(
		{ _id: runId, controlSeq: { $lt: seq } },
		{ $push: { control: { seq, action, by: { _id: user._id, username: user.username }, at, ackedAt: null } }, $max: { controlSeq: seq } }
	);
	if ((r as { modifiedCount?: number }).modifiedCount) await auditFloor(user, floorId, 'step_program.control', 'step_program_runs', runId, { action, seq, status: p.status ?? null, requestId: p.requestId ?? null }, at);
	return {};
}

async function applyRunEnd(floorId: string, e: WireEntry, runId: string): Promise<Doc> {
	const p = e.payload ?? {};
	const status = p.status === 'stopped' || p.status === 'failed' ? p.status : null;
	if (!status) throw new Park('End Status Unreadable');
	const reason = String(p.reason ?? '').slice(0, 300) || `Run ${status}`;
	const at = dateOr(p.at, dateOr(e.at, new Date()));
	const user = userOf(p.by, floorId);
	const set: Doc = { status, error: reason, endedAt: at };
	if (p.leaveCarts) set.leaveCarts = true;
	const ended = await StepProgramRun.findOneAndUpdate({ _id: runId, status: { $in: [...ACTIVE_STATUSES] } }, { $set: set }, { new: true }).select('_id').lean();
	if (ended) await auditFloor(user, floorId, 'step_program.run_end_bims', 'step_program_runs', runId, { status, reason, control: p.control ?? null, leaveCarts: !!p.leaveCarts, stopSeq: p.stopSeq ?? null }, at);
	// The end effects (carts, wax run, arm lease), once; retried by ensureFinalized itself when an earlier try failed.
	await ensureFinalized(runId, user);
	return { ended: !!ended };
}

async function applyRequestDone(floorId: string, e: WireEntry): Promise<Doc> {
	const p = e.payload ?? {};
	const id = String(p.requestId ?? '');
	if (!id) throw new Park('Request Id Missing');
	await FloorRequest.updateOne({ _id: id, floorId }, { $set: { status: 'done', result: String(p.result ?? 'Done').slice(0, 200), doneAt: dateOr(e.at, new Date()) } });
	return {};
}

// ── one entry ───────────────────────────────────────────────────────────────

async function park(floorId: string, e: WireEntry, reason: string, lease: { owner: string; epoch: number } | null): Promise<void> {
	const r = await FloorParkedEntry.updateOne(
		{ _id: `${floorId}:${e.seq}` },
		{
			$setOnInsert: {
				floorId,
				seq: e.seq,
				scope: e.scope ?? null,
				epoch: Number.isFinite(Number(e.epoch)) ? Number(e.epoch) : null,
				kind: e.kind ?? null,
				schemaVersion: e.schemaVersion ?? null,
				at: e.at ? dateOr(e.at, new Date()) : null,
				payload: e.payload ?? null,
				reason,
				lease,
				parkedAt: new Date()
			}
		},
		{ upsert: true }
	);
	if ((r as { upsertedCount?: number }).upsertedCount) {
		await FloorSyncState.updateOne({ _id: floorId }, { $inc: { parked: 1 } }, { upsert: true });
		console.error(`[floor sync] parked ${floorId} #${e.seq} ${e.kind} ${e.scope}: ${reason}`);
	}
}

/** One entry: applied, or parked. Throws on a transient failure (the floor sends it again). */
export async function applyFloorEntry(floorId: string, e: WireEntry): Promise<EntryResult> {
	const seq = Number(e?.seq);
	try {
		if (!Number.isInteger(seq) || seq < 1) throw new Park('Seq Unreadable');
		if (Number(e.schemaVersion) !== SYNC_SCHEMA_VERSION) throw new Park(`Unknown Schema Version ${String(e.schemaVersion)}`);
		if (!KINDS.has(String(e.kind))) throw new Park(`Unknown Kind ${String(e.kind)}`);
		let result: Doc | undefined;
		if (e.kind === 'request_done') {
			result = await applyRequestDone(floorId, e);
		} else {
			const runId = runIdOfScope(e.scope);
			if (!runId) throw new Park('Unknown Scope');
			const epoch = Number(e.epoch);
			if (e.kind === 'release') {
				const lease = (await FloorLease.findById(e.scope).lean()) as Doc | null;
				if (isSameRelease(lease, floorId, seq)) return { seq, status: 'applied', result: { already: true } };
			}
			const check = await leaseForEntry(floorId, e.scope, epoch, e.kind === 'run_created');
			if (!check.ok) throw new Park(check.reason, check.lease);
			const p = e.payload ?? {};
			// Runner routes check the run belongs to the device; the scope must also be this run.
			if ((e.kind === 'runner_events' || e.kind === 'cart_check') && String(p.runId ?? '') !== runId) throw new Park('Run Id Does Not Match Its Scope');
			switch (e.kind) {
				case 'run_created':
					result = await applyRunCreated(floorId, e, runId);
					break;
				case 'run_assigned':
					result = await applyRunAssigned(floorId, e, runId);
					break;
				case 'run_control':
					result = await applyRunControl(floorId, e, runId);
					break;
				case 'runner_events': {
					const r = await runnerEvents(String(p.deviceId ?? ''), runId, p.events);
					result = { accepted: r.accepted };
					break;
				}
				case 'cart_check': {
					const r = await runnerCheckCart(String(p.deviceId ?? ''), runId, Number(p.cart), typeof p.barcode === 'string' ? p.barcode : '');
					result = { decision: r.decision, reason: r.reason, agrees: r.decision === p.decision };
					if (r.decision !== p.decision) console.warn(`[floor sync] check-cart differs: run ${runId} cart ${p.cart} floor ${p.decision} cloud ${r.decision} (${r.reason ?? ''})`);
					break;
				}
				case 'run_end':
					result = await applyRunEnd(floorId, e, runId);
					break;
				case 'release':
					result = { release: await releaseLease(floorId, e.scope, epoch, seq) };
					break;
			}
		}
		await FloorSyncState.updateOne({ _id: floorId }, { $max: { appliedThroughSeq: seq }, $set: { lastSyncAt: new Date() } }, { upsert: true });
		return { seq, status: 'applied', ...(result ? { result } : {}) };
	} catch (err) {
		const p = asPark(err);
		if (!p) throw err;
		await park(floorId, e, p.reason, p.lease);
		return { seq, status: 'parked', reason: p.reason, lease: p.lease };
	}
}

/**
 * A batch, in seq order. Stops at the first transient failure: the entries before
 * it are answered, the rest are sent again by the floor. `error` says why it stopped.
 */
export async function applyFloorEntries(floorId: string, entries: WireEntry[]): Promise<{ results: EntryResult[]; error: string | null }> {
	await connectDB();
	const sorted = [...entries].sort((a, b) => Number(a?.seq) - Number(b?.seq));
	const results: EntryResult[] = [];
	for (const e of sorted) {
		try {
			results.push(await applyFloorEntry(floorId, e));
		} catch (err) {
			return { results, error: err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300) };
		}
	}
	return { results, error: null };
}

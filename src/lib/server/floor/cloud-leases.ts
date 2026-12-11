/**
 * The cloud's side of the floor's leases (LOCAL-FIRST-1-C, "Who Owns What",
 * Phase 3). Runs on Vercel; harmless until a floor asks for a lease: with no
 * floor_leases row, nothing here changes any run.
 *
 *   acquireLease       POST /api/agent/floor/lease: a run made on the floor (fresh id) is handed to it at epoch 1
 *   leaseForEntry      the epoch check every floor change passes before it is applied
 *   releaseLease       the floor's release entry: back to the cloud, epoch + 1
 *   reclaimFromFloor   an admin takes a scope back by force (epoch + 1, audit row with the reason)
 *   floorHeldControl   the office's Pause / Resume / Stop on a run the floor holds:
 *                      Stop becomes a request sent down to the floor, the rest are refused
 *
 * The run itself carries a copy of the hold (step_program_runs.floorHeld), so the
 * cloud's own step run actions refuse a floor-held run without another read.
 * The lease row is the truth; the copy is written after it and cleared after it.
 */
import { AuditLog, FloorLease, FloorRequest, StepProgramRun, connectDB, generateId } from '$lib/server/db';
import { StepProgramError } from '$lib/server/step-program/service';
import { isTerminal, opRef, type User } from '$lib/server/step-program/common';
import type { RunnerControlAction } from '$lib/step-program/types';

export const HELD_BY_THE_FLOOR = 'Held By The Floor';
export const CLOUD_OWNER = 'cloud';
export const FLOOR_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
import { runIdOfScope, runScopeOf } from './scope';

export { runIdOfScope, runScopeOf };

type Doc = Record<string, any>;

export const floorOwner = (floorId: string) => `floor:${floorId}`;

/** Who a floor's own changes are written by when no operator is named. */
export const floorUser = (floorId: string): User => ({ _id: floorOwner(floorId), username: `Floor ${floorId}` });

/** An audit row for a lease change (never fails the change it records). */
async function leaseAudit(user: User, action: string, scope: string, data: Record<string, unknown>): Promise<void> {
	try {
		await AuditLog.create({ _id: generateId(), tableName: 'floor_leases', recordId: scope, action, newData: { ...data, userId: user._id }, changedAt: new Date(), changedBy: user.username });
	} catch (e) {
		console.error('[floor lease] audit failed:', action, scope, e instanceof Error ? e.message : e);
	}
}

export type LeaseAnswer = { ok: true; owner: string; epoch: number } | { ok: false; status: number; error: string; lease?: { owner: string; epoch: number } | null };

/**
 * A lease for a run the floor made. Phase 3 leases only runs born on the floor:
 * the id is new, so no one else can hold it. Granted at epoch 1; asking again
 * gets the same answer. Refused: a run the cloud already has without a lease
 * (a cloud run is never handed over in Phase 3), a finalized or ended run,
 * a scope another floor holds, a scope already given back.
 */
export async function acquireLease(floorId: string, scope: string, now = new Date()): Promise<LeaseAnswer> {
	if (!FLOOR_ID_RE.test(floorId)) return { ok: false, status: 400, error: 'Unknown Floor' };
	const runId = runIdOfScope(scope);
	if (!runId) return { ok: false, status: 400, error: 'Unknown Scope' };
	await connectDB();
	const owner = floorOwner(floorId);
	const cur = (await FloorLease.findById(scope).lean()) as Doc | null;
	if (cur) {
		if (cur.owner === owner) return { ok: true, owner, epoch: Number(cur.epoch) };
		return { ok: false, status: 409, error: cur.owner === CLOUD_OWNER ? 'Lease Already Given Back' : 'Held By Another Floor', lease: { owner: cur.owner, epoch: Number(cur.epoch) } };
	}
	const run = (await StepProgramRun.findById(runId).select('_id status finalizedAt floorHeld').lean()) as Doc | null;
	if (run && (run.finalizedAt || isTerminal(run.status))) return { ok: false, status: 409, error: 'Run Finalized' };
	if (run && !run.floorHeld) return { ok: false, status: 409, error: 'Only Runs Made On The Floor' };
	try {
		await FloorLease.create({ _id: scope, owner, epoch: 1, floorId, grantedAt: now });
	} catch (e) {
		if ((e as { code?: number })?.code !== 11000) throw e;
		// A concurrent ask (the floor's retry) made it first: its row decides.
		const again = (await FloorLease.findById(scope).lean()) as Doc | null;
		if (again?.owner === owner) return { ok: true, owner, epoch: Number(again.epoch) };
		return { ok: false, status: 409, error: 'Held By Another Floor', lease: again ? { owner: again.owner, epoch: Number(again.epoch) } : null };
	}
	await leaseAudit(floorUser(floorId), 'floor.lease_grant', scope, { owner, epoch: 1 });
	return { ok: true, owner, epoch: 1 };
}

export type EntryLease = { ok: true; lease: Doc } | { ok: false; reason: string; lease: { owner: string; epoch: number } | null };

/**
 * The epoch check (LOCAL-FIRST-1-C, "Changing Records Need A Lease"): a floor
 * change is applied only while this floor owns the scope at exactly that epoch.
 * `createIfMissing`: the run_created entry of a run made offline turns its
 * provisional lease into a real one (epoch 1; the run is new, no one else has it).
 */
export async function leaseForEntry(floorId: string, scope: string, epoch: number, createIfMissing = false, now = new Date()): Promise<EntryLease> {
	const owner = floorOwner(floorId);
	let lease = (await FloorLease.findById(scope).lean()) as Doc | null;
	if (!lease && createIfMissing && runIdOfScope(scope) && epoch === 1) {
		const runId = runIdOfScope(scope)!;
		const run = (await StepProgramRun.findById(runId).select('_id').lean()) as Doc | null;
		if (run) return { ok: false, reason: 'Run Exists Without A Lease', lease: null };
		try {
			await FloorLease.create({ _id: scope, owner, epoch: 1, floorId, grantedAt: now, fromProvisional: true });
			await leaseAudit(floorUser(floorId), 'floor.lease_grant', scope, { owner, epoch: 1, fromProvisional: true });
		} catch (e) {
			if ((e as { code?: number })?.code !== 11000) throw e;
		}
		lease = (await FloorLease.findById(scope).lean()) as Doc | null;
	}
	if (!lease) return { ok: false, reason: 'No Lease', lease: null };
	const now_ = { owner: String(lease.owner), epoch: Number(lease.epoch) };
	if (lease.owner !== owner) return { ok: false, reason: lease.releasedBy === 'reclaim' ? 'Reclaimed From Floor' : 'Not Held By This Floor', lease: now_ };
	if (Number(lease.epoch) !== Number(epoch)) return { ok: false, reason: 'Epoch Mismatch', lease: now_ };
	return { ok: true, lease };
}

/** The run's copy of the hold, written after the lease row (a missing run is fine: run_created writes it). */
export async function markRunHeld(runId: string, floorId: string, epoch: number, at = new Date()): Promise<void> {
	await StepProgramRun.updateOne({ _id: runId }, { $set: { floorHeld: { owner: floorOwner(floorId), floorId, epoch, at } } });
}

/**
 * The floor's release entry: the scope goes back to the cloud, epoch + 1. The
 * cloud has applied every earlier entry of this floor by now (it applies in seq
 * order). A release sent again after it landed is answered as applied.
 */
export async function releaseLease(floorId: string, scope: string, epoch: number, seq: number, now = new Date()): Promise<'released' | 'already'> {
	const owner = floorOwner(floorId);
	const r = await FloorLease.updateOne(
		{ _id: scope, owner, epoch },
		{ $set: { owner: CLOUD_OWNER, releasedAt: now, releaseSeq: seq, releasedBy: 'release' }, $inc: { epoch: 1 } }
	);
	const runId = runIdOfScope(scope);
	if (!(r as { modifiedCount?: number }).modifiedCount) return 'already';
	if (runId) await StepProgramRun.updateOne({ _id: runId }, { $set: { floorHeld: null } });
	await leaseAudit(floorUser(floorId), 'floor.lease_release', scope, { epoch, newEpoch: epoch + 1, releaseSeq: seq });
	return 'released';
}

/** True when this release already landed (the floor sent it again). */
export function isSameRelease(lease: Doc | null, floorId: string, seq: number): boolean {
	return !!lease && lease.owner === CLOUD_OWNER && lease.releasedBy === 'release' && lease.floorId === floorId && Number(lease.releaseSeq) === Number(seq);
}

/**
 * Reclaim From Floor: an admin takes a scope back, for example when the floor
 * server is dead. Epoch + 1, so every floor change made under the old epoch that
 * arrives later is parked, never applied. Pending office requests for the scope
 * are closed. No time-based expiry exists anywhere: this and the floor's own
 * release are the only ways back.
 */
export async function reclaimFromFloor(user: User, scope: string, reason: string, now = new Date()): Promise<{ scope: string; from: string; epoch: number }> {
	const why = String(reason ?? '').trim().slice(0, 500);
	if (!why) throw new StepProgramError(400, 'Reason Required');
	if (!runIdOfScope(scope)) throw new StepProgramError(400, 'Unknown Scope');
	await connectDB();
	const cur = (await FloorLease.findById(scope).lean()) as Doc | null;
	if (!cur) throw new StepProgramError(404, 'No Lease');
	if (!String(cur.owner).startsWith('floor:')) throw new StepProgramError(409, 'Not Held By A Floor');
	const r = await FloorLease.updateOne(
		{ _id: scope, owner: cur.owner, epoch: cur.epoch },
		{ $set: { owner: CLOUD_OWNER, releasedAt: now, releasedBy: 'reclaim', reclaim: { by: opRef(user), reason: why, at: now } }, $inc: { epoch: 1 } }
	);
	if (!(r as { modifiedCount?: number }).modifiedCount) throw new StepProgramError(409, 'Lease Changed, Try Again');
	const runId = runIdOfScope(scope)!;
	await StepProgramRun.updateOne({ _id: runId }, { $set: { floorHeld: null } });
	await FloorRequest.updateMany({ scope, status: 'pending' }, { $set: { status: 'done', result: 'Reclaimed', doneAt: now } });
	const epoch = Number(cur.epoch) + 1;
	await leaseAudit(user, 'floor.reclaim', scope, { from: cur.owner, oldEpoch: Number(cur.epoch), epoch, reason: why });
	return { scope, from: String(cur.owner), epoch };
}

/**
 * The office's control of a run the floor holds (the run's floorHeld copy is
 * set). Stop is sent down to the floor as a request; the floor applies it and its
 * result comes back up through the outbox. Everything else is refused.
 */
export async function floorHeldControl(user: User, run: Doc, action: RunnerControlAction): Promise<void> {
	if (action !== 'stop') throw new StepProgramError(409, HELD_BY_THE_FLOOR);
	if (isTerminal(run.status)) throw new StepProgramError(409, 'Run Already Ended');
	const floorId = String(run.floorHeld?.floorId ?? '');
	const runId = String(run._id);
	const scope = runScopeOf(runId);
	const pending = (await FloorRequest.findOne({ scope, action: 'stop', status: 'pending' }).select('_id').lean()) as Doc | null;
	if (pending) return;
	const _id = generateId();
	await FloorRequest.create({ _id, floorId, scope, runId, action: 'stop', by: opRef(user), status: 'pending' });
	try {
		await AuditLog.create({
			_id: generateId(),
			tableName: 'step_program_runs',
			recordId: runId,
			action: 'step_program.control',
			newData: { action: 'stop', seq: null, sentToFloor: floorId, requestId: _id, userId: user._id },
			changedAt: new Date(),
			changedBy: user.username
		});
	} catch (e) {
		console.error('[floor lease] audit failed:', e instanceof Error ? e.message : e);
	}
}

/** What a floor reads from the cloud: its pending office requests and the scopes taken back from it. */
export async function requestsFor(floorId: string, now = new Date()): Promise<{ requests: Doc[]; reclaimed: string[] }> {
	await connectDB();
	const requests = (await FloorRequest.find({ floorId, status: 'pending' }).sort({ createdAt: 1 }).limit(20).select('_id scope runId action by createdAt').lean()) as Doc[];
	const since = new Date(now.getTime() - 30 * 24 * 3600_000);
	const reclaimed = (await FloorLease.find({ floorId, releasedBy: 'reclaim', releasedAt: { $gte: since } }).select('_id').limit(200).lean()) as Doc[];
	return { requests: JSON.parse(JSON.stringify(requests)), reclaimed: reclaimed.map((r) => String(r._id)) };
}

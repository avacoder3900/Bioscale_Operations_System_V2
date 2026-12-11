/**
 * The cloud's side of Phase 3 (LOCAL-FIRST-1-C) against an in-memory database:
 * lease grant, the epoch check and parking, release (and sent twice), Reclaim
 * From Floor, run_created making a provisional lease real, and the office Stop
 * becoming a request.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({ events: [] as { deviceId: string; runId: string }[], finalized: [] as string[], claimed: [] as string[] }));

vi.mock('$lib/server/db', async () => {
	const { fakeModels } = await import('$lib/server/step-program/__tests__/fake-db');
	return {
		connectDB: async () => {},
		generateId: (() => {
			let n = 0;
			return () => `gen${++n}`;
		})(),
		...fakeModels(['FloorLease', 'FloorRequest', 'FloorParkedEntry', 'FloorSyncState', 'StepProgram', 'StepProgramRun', 'WaxFillingRun', 'AuditLog'])
	};
});
vi.mock('$lib/server/step-program/service', () => {
	class StepProgramError extends Error {
		constructor(
			public status: number,
			message: string
		) {
			super(message);
		}
	}
	return {
		StepProgramError,
		runnerEvents: vi.fn(async (deviceId: string, runId: string) => {
			h.events.push({ deviceId, runId });
			return { accepted: 1 };
		}),
		runnerCheckCart: vi.fn(async () => ({ decision: 'fill', reason: null }))
	};
});
vi.mock('$lib/server/step-program/runs', () => ({
	claimRunLease: vi.fn(async (runId: string) => {
		h.claimed.push(runId);
	}),
	ensureFinalized: vi.fn(async (runId: string) => {
		h.finalized.push(runId);
	})
}));
vi.mock('$lib/server/robot-arm-motion', () => ({ ArmMotionBusy: class extends Error {} }));

import * as db from '$lib/server/db';
import type { FakeModel } from '$lib/server/step-program/__tests__/fake-db';
import { HELD_BY_THE_FLOOR, acquireLease, floorHeldControl, reclaimFromFloor, requestsFor } from './cloud-leases';
import { applyFloorEntries, applyFloorEntry, SYNC_SCHEMA_VERSION, type WireEntry } from './cloud-sync';

const M = db as unknown as Record<string, FakeModel>;
const ADMIN = { _id: 'a1', username: 'admin' };
const scope = (id = 'r1') => `run:${id}`;

const entry = (seq: number, kind: string, payload: Record<string, unknown> = {}, over: Partial<WireEntry> = {}): WireEntry => ({
	seq,
	at: new Date().toISOString(),
	scope: scope(),
	epoch: 1,
	kind,
	payload: { runId: 'r1', ...payload },
	schemaVersion: SYNC_SCHEMA_VERSION,
	...over
});

const created = (provisional = false) =>
	entry(1, 'run_created', {
		run: { _id: 'r1', programId: 'p1', waxRunId: 'w1', fluid: 'wax', carts: 2, status: 'queued', deviceId: 'dev', robot: { _id: 'robot-b07', name: 'OT-2 B07' }, startedBy: { _id: 'u1', username: 'alice' }, control: [], controlSeq: 0 },
		program: { _id: 'p1', name: '2 Carts', robot: { _id: 'robot-b07' } },
		waxRun: { _id: 'w1', status: 'Loading' },
		programJson: '{"schema":"x"}',
		provisional
	});

beforeEach(() => {
	for (const m of ['FloorLease', 'FloorRequest', 'FloorParkedEntry', 'FloorSyncState', 'StepProgram', 'StepProgramRun', 'WaxFillingRun', 'AuditLog']) M[m].reset();
	h.events = [];
	h.finalized = [];
	h.claimed = [];
});

describe('Lease grant', () => {
	it('a new run id is granted at epoch 1; asking again gets the same answer', async () => {
		expect(await acquireLease('imac', scope())).toEqual({ ok: true, owner: 'floor:imac', epoch: 1 });
		expect(await acquireLease('imac', scope())).toEqual({ ok: true, owner: 'floor:imac', epoch: 1 });
		expect(M.FloorLease.all()).toHaveLength(1);
		expect(M.AuditLog.all().filter((a) => a.action === 'floor.lease_grant')).toHaveLength(1);
	});

	it('refuses another floor, a cloud run and bad input', async () => {
		await acquireLease('imac', scope());
		expect(await acquireLease('lab2', scope())).toMatchObject({ ok: false, status: 409, error: 'Held By Another Floor' });
		M.StepProgramRun.reset([{ _id: 'cloudrun', status: 'running', floorHeld: null }]);
		expect(await acquireLease('imac', scope('cloudrun'))).toMatchObject({ ok: false, error: 'Only Runs Made On The Floor' });
		expect(await acquireLease('IMAC!', scope())).toMatchObject({ ok: false, status: 400 });
		expect(await acquireLease('imac', 'bucket:x')).toMatchObject({ ok: false, status: 400 });
	});
});

describe('Sync and the epoch check', () => {
	it('run_created of a run made offline makes the lease and the rows, once', async () => {
		const r = await applyFloorEntry('imac', created(true));
		expect(r.status).toBe('applied');
		expect(M.FloorLease.get(scope())).toMatchObject({ owner: 'floor:imac', epoch: 1, fromProvisional: true });
		expect(M.StepProgramRun.get('r1')).toMatchObject({ status: 'queued', programJson: '{"schema":"x"}', floorHeld: { owner: 'floor:imac', epoch: 1 } });
		expect(M.StepProgram.get('p1')).toBeTruthy();
		expect(M.WaxFillingRun.get('w1')).toMatchObject({ armWaxFill: { stepProgramRunId: 'r1', madeOnFloor: 'imac' } });
		expect(h.claimed).toEqual(['r1']);
		expect((await applyFloorEntry('imac', created(true))).status).toBe('applied');
		expect(h.claimed).toEqual(['r1']);
		expect(M.AuditLog.all().filter((a) => a.action === 'step_program.run_start')).toHaveLength(1);
		expect(M.FloorSyncState.get('imac')).toMatchObject({ appliedThroughSeq: 1 });
	});

	it('run_created for a run the cloud already has without a lease is parked', async () => {
		M.StepProgramRun.reset([{ _id: 'r1', status: 'running', floorHeld: null }]);
		const r = await applyFloorEntry('imac', created(true));
		expect(r).toMatchObject({ status: 'parked', reason: 'Run Exists Without A Lease' });
		expect(M.FloorParkedEntry.get('imac:1')).toMatchObject({ kind: 'run_created', reason: 'Run Exists Without A Lease' });
		expect(M.FloorSyncState.get('imac')).toMatchObject({ parked: 1 });
	});

	it('a wrong epoch, another floor or no lease is parked, never applied', async () => {
		await applyFloorEntry('imac', created());
		const ctl = (over: Partial<WireEntry>) => entry(2, 'run_control', { seq: 1, action: 'pause', by: { _id: 'u1', username: 'alice' } }, over);
		expect(await applyFloorEntry('imac', ctl({ epoch: 2 }))).toMatchObject({ status: 'parked', reason: 'Epoch Mismatch', lease: { owner: 'floor:imac', epoch: 1 } });
		expect(await applyFloorEntry('lab2', ctl({}))).toMatchObject({ status: 'parked', reason: 'Not Held By This Floor' });
		expect(await applyFloorEntry('imac', ctl({ scope: scope('r9'), payload: { runId: 'r9', seq: 1, action: 'pause' } }))).toMatchObject({ status: 'parked', reason: 'No Lease' });
		expect(M.StepProgramRun.get('r1')!.control).toHaveLength(0);
		expect(await applyFloorEntry('imac', ctl({}))).toMatchObject({ status: 'applied' });
		expect(M.StepProgramRun.get('r1')).toMatchObject({ controlSeq: 1, control: [{ seq: 1, action: 'pause' }] });
		// the same control sent again changes nothing
		await applyFloorEntry('imac', ctl({}));
		expect(M.StepProgramRun.get('r1')!.control).toHaveLength(1);
	});

	it('runner events go through runnerEvents with the scope checked', async () => {
		await applyFloorEntry('imac', created());
		expect(await applyFloorEntry('imac', entry(2, 'runner_events', { deviceId: 'dev', events: [] }))).toMatchObject({ status: 'applied', result: { accepted: 1 } });
		expect(h.events).toEqual([{ deviceId: 'dev', runId: 'r1' }]);
		expect(await applyFloorEntry('imac', entry(3, 'runner_events', { runId: 'other', deviceId: 'dev', events: [] }))).toMatchObject({ status: 'parked', reason: 'Run Id Does Not Match Its Scope' });
	});

	it('release gives the scope back (epoch + 1) and clears the hold; sent twice it is still applied', async () => {
		await applyFloorEntry('imac', created());
		const rel = entry(5, 'release', { status: 'completed' });
		expect(await applyFloorEntry('imac', rel)).toMatchObject({ status: 'applied', result: { release: 'released' } });
		expect(M.FloorLease.get(scope())).toMatchObject({ owner: 'cloud', epoch: 2, releaseSeq: 5, releasedBy: 'release' });
		expect(M.StepProgramRun.get('r1')!.floorHeld).toBeNull();
		expect(await applyFloorEntry('imac', rel)).toMatchObject({ status: 'applied', result: { already: true } });
		// a later change under the old epoch is parked
		expect(await applyFloorEntry('imac', entry(6, 'run_control', { seq: 2, action: 'stop' }))).toMatchObject({ status: 'parked', reason: 'Not Held By This Floor' });
		expect(await acquireLease('imac', scope())).toMatchObject({ ok: false, error: 'Lease Already Given Back' });
	});

	it('run_end ends an active run and runs the end effects', async () => {
		await applyFloorEntry('imac', created());
		expect(await applyFloorEntry('imac', entry(2, 'run_end', { status: 'stopped', reason: 'Stopped Before The Runner Took It' }))).toMatchObject({ status: 'applied', result: { ended: true } });
		expect(M.StepProgramRun.get('r1')).toMatchObject({ status: 'stopped', error: 'Stopped Before The Runner Took It' });
		expect(h.finalized).toEqual(['r1']);
	});

	it('a transient failure stops the batch; unknown kinds and versions are parked', async () => {
		expect(await applyFloorEntry('imac', entry(1, 'mystery'))).toMatchObject({ status: 'parked', reason: 'Unknown Kind mystery' });
		expect(await applyFloorEntry('imac', entry(2, 'run_created', {}, { schemaVersion: 9 }))).toMatchObject({ status: 'parked' });
		const fail = vi.spyOn(M.FloorLease, 'findById').mockImplementationOnce(() => {
			throw new Error('Atlas down');
		});
		const r = await applyFloorEntries('imac', [created(), entry(2, 'runner_events', { deviceId: 'dev', events: [] })]);
		expect(r.error).toBe('Atlas down');
		expect(r.results).toHaveLength(0);
		fail.mockRestore();
	});
});

describe('Reclaim From Floor', () => {
	it('takes the scope back with a reason; old-epoch changes are then parked', async () => {
		await applyFloorEntry('imac', created());
		await expect(reclaimFromFloor(ADMIN, scope(), ' ')).rejects.toThrow('Reason Required');
		expect(await reclaimFromFloor(ADMIN, scope(), 'Floor Server Dead')).toEqual({ scope: scope(), from: 'floor:imac', epoch: 2 });
		expect(M.FloorLease.get(scope())).toMatchObject({ owner: 'cloud', epoch: 2, releasedBy: 'reclaim', reclaim: { reason: 'Floor Server Dead' } });
		expect(M.StepProgramRun.get('r1')!.floorHeld).toBeNull();
		expect(M.AuditLog.all().some((a) => a.action === 'floor.reclaim')).toBe(true);
		expect(await applyFloorEntry('imac', entry(2, 'run_control', { seq: 1, action: 'pause' }))).toMatchObject({ status: 'parked', reason: 'Reclaimed From Floor' });
		expect((await requestsFor('imac')).reclaimed).toEqual([scope()]);
		await expect(reclaimFromFloor(ADMIN, scope(), 'again')).rejects.toThrow('Not Held By A Floor');
	});
});

describe('Held By The Floor', () => {
	const held = { _id: 'r1', status: 'running', floorHeld: { owner: 'floor:imac', floorId: 'imac', epoch: 1 } };

	it('Pause and Resume from the office are refused', async () => {
		await expect(floorHeldControl(ADMIN, held, 'pause')).rejects.toThrow(HELD_BY_THE_FLOOR);
		await expect(floorHeldControl(ADMIN, held, 'resume')).rejects.toThrow(HELD_BY_THE_FLOOR);
	});

	it('Stop becomes one request for the floor, closed by its request_done', async () => {
		await floorHeldControl(ADMIN, held, 'stop');
		await floorHeldControl(ADMIN, held, 'stop');
		const rows = M.FloorRequest.all();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ floorId: 'imac', runId: 'r1', action: 'stop', status: 'pending', by: { _id: 'a1', username: 'admin' } });
		expect((await requestsFor('imac')).requests.map((r) => r._id)).toEqual([rows[0]._id]);
		const done = await applyFloorEntry('imac', { seq: 9, scope: `request:${rows[0]._id}`, epoch: 0, kind: 'request_done', payload: { requestId: rows[0]._id, result: 'Sent' }, schemaVersion: SYNC_SCHEMA_VERSION });
		expect(done.status).toBe('applied');
		expect(M.FloorRequest.get(rows[0]._id)).toMatchObject({ status: 'done', result: 'Sent' });
		await expect(floorHeldControl(ADMIN, { ...held, status: 'stopped' }, 'stop')).rejects.toThrow('Run Already Ended');
	});
});

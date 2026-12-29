/**
 * Runs the floor owns (LOCAL-FIRST-1-C Phase 3): Start on and off line, the lease
 * as the cloud answers, local Pause / Stop / events, the office's Stop sent down,
 * sessions kept for Option B, and the off switch (today's behaviour exactly).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';

vi.mock('$lib/step-program/compile', () => ({ compileArmWaxLine: vi.fn() }));
vi.mock('$lib/step-program/check', () => ({ checkProgram: vi.fn() }));

import { compileArmWaxLine } from '$lib/step-program/compile';
import { checkProgram } from '$lib/step-program/check';
import { tinyProgram } from '$lib/server/step-program/__tests__/program-fixture';
import { FakeFloorDb } from './__tests__/fake-floor-db';
import { CloudClient } from './cloud';
import { HEARTBEATS } from './heartbeat';
import { OUTBOX, SCHEMA_VERSION, viaFloorSync, type OutboxEntry } from './outbox';
import { OWNED, confirmLease, controlOwned, getOwned, leaseLost, leaseSummary, recordOwnedEvents, type OwnedCtx } from './owned';
import { NO_SNAPSHOT, REAGENT_OFFLINE, SNAPSHOTS, floorStartStepRun, type StartDeps, type StartSnapshot } from './start';
import { REQUESTS_DONE, applyRequest, applyRequests } from './requests';
import { SESSIONS, keptUser, sessionIdOf, validateOnFloor } from './sessions';
import { floorConfig, floorEnabled, floorRunsEnabled } from './config';
import { cloudSender } from './forward';
import { floorCached, floorCloudDown, floorControl, floorStart, floorStepPanel, floorStepRun } from './page-gate';

const ROBOT = 'robot-b07';
const DEV = 'ot2-b07-steprunner';
const USER = { _id: 'u1', username: 'alice' };
const OK_CHECK = { ok: true, errors: [], warnings: [], checkerVersion: 't', checkedAt: '', summary: {} };

function snapshot(over: Partial<StartSnapshot> = {}): StartSnapshot {
	return {
		_id: ROBOT,
		robot: { _id: ROBOT, name: 'OT-2 B07', slot: 'b07', deviceId: DEV },
		set: null,
		settings: { robotId: ROBOT, fillKind: 'wax', scanPresenceOnly: false, skipTipCalError: false, cartPosition: 1, waxSourceLot: 'WAX-1' },
		options: { liftMode: 'home', rowsPerTrip: 1, touchTipSpeed: 10, touchTipRadius: 1 } as any,
		inputs: { robot: { id: ROBOT, name: 'OT-2 B07', slot: 'b07' }, tip: { firstTipIndex: 5, exact: true, refilled: false } } as any,
		error: null,
		takenAt: new Date(),
		...over
	};
}

interface H {
	db: FakeFloorDb;
	ctx: OwnedCtx;
	cloud: CloudClient;
	calls: { url: string; headers: Record<string, string>; body: any }[];
	answer: { status: number; body: unknown } | Error;
	deps: StartDeps;
}

function harness(): H {
	const db = new FakeFloorDb();
	const h = { db, calls: [], answer: { status: 200, body: { ok: true } } } as unknown as H;
	h.cloud = new CloudClient({ cloudUrl: 'https://cloud.test', agentKey: 'agent', syncKey: 'sync' }, async (url, init) => {
		h.calls.push({ url, headers: init.headers as Record<string, string>, body: init.body ? JSON.parse(String(init.body)) : null });
		if (h.answer instanceof Error) throw h.answer;
		return new Response(JSON.stringify(h.answer.body), { status: h.answer.status });
	});
	h.ctx = { db, outbox: null, bus: new EventEmitter(), floorId: 'imac' };
	h.deps = { takeSnapshot: vi.fn(async () => snapshot()), liveProblem: vi.fn(async () => null) };
	return h;
}

const outbox = (h: H) => h.db.collection(OUTBOX).rows().sort((a, b) => a.seq - b.seq) as OutboxEntry[];
const runnerSeen = (h: H) => h.db.collection(HEARTBEATS).insertOne({ _id: DEV, receivedAt: new Date() });
const start = (h: H, online: boolean, input = {}) => floorStartStepRun({ ctx: h.ctx, cloud: h.cloud, online, deps: h.deps }, USER, { robotId: ROBOT, carts: 2, tiprackRefilled: false, ...input });

let h: H;
beforeEach(async () => {
	vi.mocked(compileArmWaxLine).mockReset().mockReturnValue(tinyProgram());
	vi.mocked(checkProgram).mockReset().mockReturnValue(OK_CHECK as any);
	h = harness();
	await runnerSeen(h);
});

describe('Start on the floor', () => {
	it('offline: the run is made locally with a provisional lease and a run_created entry, no cloud call', async () => {
		await h.db.collection(SNAPSHOTS).insertOne(snapshot() as any);
		const v = await start(h, false);
		expect(v.status).toBe('queued');
		expect(h.calls).toHaveLength(0);
		const doc = await getOwned(h.db, v._id);
		expect(doc!.lease).toMatchObject({ epoch: 1, provisional: true, releasedAt: null, lostAt: null });
		const [e] = outbox(h);
		expect(e).toMatchObject({ kind: 'run_created', scope: `run:${v._id}`, epoch: 1 });
		expect(e.payload.run._id).toBe(v._id);
		expect(e.payload.waxRun._id).toBe(e.payload.run.waxRunId);
		expect(e.payload.program._id).toBe(e.payload.run.programId);
		expect(typeof e.payload.programJson).toBe('string');
		expect(h.deps.liveProblem).not.toHaveBeenCalled();
	});

	it('reconnect: the cloud applying run_created confirms the lease', async () => {
		await h.db.collection(SNAPSHOTS).insertOne(snapshot() as any);
		const v = await start(h, false);
		await confirmLease(h.ctx, v._id);
		const doc = await getOwned(h.db, v._id);
		expect(doc!.lease.provisional).toBe(false);
		expect(doc!.lease.confirmedAt).toBeInstanceOf(Date);
		expect((await leaseSummary(h.db)).provisional).toBe(0);
	});

	it('online: the lease is taken first with the floor key, and the run is not provisional', async () => {
		const v = await start(h, true);
		expect(h.calls).toHaveLength(1);
		expect(h.calls[0].url).toBe('https://cloud.test/api/agent/floor/lease');
		expect(h.calls[0].headers['x-floor-sync-key']).toBe('sync');
		expect(h.calls[0].body).toEqual({ floorId: 'imac', scope: `run:${v._id}` });
		expect((await getOwned(h.db, v._id))!.lease.provisional).toBe(false);
		expect(h.deps.liveProblem).toHaveBeenCalledWith(ROBOT, 'WAX-1', 2);
		// the snapshot was kept for the next offline Start
		expect(await h.db.collection(SNAPSHOTS).findOne({ _id: ROBOT })).not.toBeNull();
	});

	it('online but no answer: provisional, the run still starts', async () => {
		h.answer = new Error('fetch failed');
		const v = await start(h, true);
		expect((await getOwned(h.db, v._id))!.lease.provisional).toBe(true);
	});

	it('a refused lease makes no run', async () => {
		h.answer = { status: 409, body: { error: 'Held By Another Floor' } };
		await expect(start(h, true)).rejects.toThrow('Lease Refused: Held By Another Floor');
		expect(h.db.collection(OWNED).rows()).toHaveLength(0);
		expect(outbox(h)).toHaveLength(0);
	});

	it('refusals: reagent, no snapshot offline, runner offline, a run already active', async () => {
		await expect(start(h, false)).rejects.toThrow(NO_SNAPSHOT);
		await h.db.collection(SNAPSHOTS).insertOne(snapshot({ settings: { ...snapshot().settings, fillKind: 'reagent' } }) as any);
		await expect(start(h, false)).rejects.toThrow(REAGENT_OFFLINE);
		await h.db.collection(SNAPSHOTS).replaceOne({ _id: ROBOT }, snapshot() as any);
		await h.db.collection(HEARTBEATS).deleteMany({});
		await expect(start(h, false)).rejects.toThrow('Runner Offline');
		await runnerSeen(h);
		await start(h, false);
		await expect(start(h, false)).rejects.toThrow('Step Program Run Active');
	});
});

describe('Control and events on a run the floor holds', () => {
	async function running(h: H) {
		const v = await start(h, true);
		await h.db.collection(OWNED).updateOne({ _id: v._id }, { $set: { status: 'running', assignedAt: new Date(), lastEventAt: new Date() } });
		return v._id;
	}

	it('Pause is local: a control on the copy and a run_control entry with the epoch', async () => {
		const id = await running(h);
		expect(await controlOwned(h.ctx, USER, id, 'pause', Date.now())).not.toBeNull();
		expect((await getOwned(h.db, id))!.control.at(-1)).toMatchObject({ seq: 1, action: 'pause' });
		const e = outbox(h).at(-1)!;
		expect(e).toMatchObject({ kind: 'run_control', epoch: 1 });
		expect(e.payload).toMatchObject({ runId: id, seq: 1, action: 'pause' });
	});

	it('Stop before the runner took the run: run_control, run_end, release, in order', async () => {
		const v = await start(h, true);
		await controlOwned(h.ctx, USER, v._id, 'stop', Date.now());
		const kinds = outbox(h).map((e) => e.kind);
		expect(kinds).toEqual(['run_created', 'run_control', 'run_end', 'release']);
		const doc = await getOwned(h.db, v._id);
		expect(doc!.status).toBe('stopped');
		expect(doc!.lease.releasedAt).toBeInstanceOf(Date);
		expect(doc!.lease.releaseSeq).toBe(outbox(h).at(-1)!.seq);
	});

	it('a terminal run_state event writes the release entry after the events', async () => {
		const id = await running(h);
		const at = new Date().toISOString();
		const r = await recordOwnedEvents(h.ctx, DEV, id, [{ seq: 1, at, kind: 'run_state', detail: { state: 'completed' } } as any]);
		expect(r!.accepted).toBe(1);
		const tail = outbox(h).slice(-2);
		expect(tail.map((e) => e.kind)).toEqual(['runner_events', 'release']);
		expect(tail.every((e) => e.epoch === 1)).toBe(true);
		expect((await getOwned(h.db, id))!.status).toBe('completed');
	});

	it('a run the floor never made: null, the caller uses the cloud', async () => {
		expect(await controlOwned(h.ctx, USER, 'not-ours', 'pause', Date.now())).toBeNull();
		expect(await recordOwnedEvents(h.ctx, DEV, 'not-ours', [])).toBeNull();
	});

	it('lease lost: runner facts go again epoch 0, the floor stops answering', async () => {
		const id = await running(h);
		await recordOwnedEvents(h.ctx, DEV, id, [{ seq: 1, at: new Date().toISOString(), kind: 'step_start', track: 'ot2', stepId: 's1', detail: {} } as any]);
		expect(await leaseLost(h.ctx, id, 'Reclaimed From Floor')).toBe(true);
		const ev = outbox(h).find((e) => e.kind === 'runner_events')!;
		expect(ev.epoch).toBe(0);
		expect(viaFloorSync(ev)).toBe(false);
		expect(await controlOwned(h.ctx, USER, id, 'pause', Date.now())).toBeNull();
		expect(await leaseLost(h.ctx, id, 'again')).toBe(false);
	});
});

describe('The office Stop, sent down', () => {
	it('a Stop request stops the run once, by the office user, and reports back', async () => {
		const v = await start(h, true);
		await h.db.collection(OWNED).updateOne({ _id: v._id }, { $set: { status: 'running', lastEventAt: new Date() } });
		const req = { _id: 'req1', runId: v._id, action: 'stop', by: { _id: 'u9', username: 'office' } };
		expect(await applyRequest(h.ctx, req)).toBe('Sent');
		const doc = await getOwned(h.db, v._id);
		expect(doc!.control.at(-1)).toMatchObject({ action: 'stop', by: { _id: 'u9', username: 'office' } });
		const done = outbox(h).at(-1)!;
		expect(done).toMatchObject({ kind: 'request_done', scope: 'request:req1', payload: { requestId: 'req1', result: 'Sent' } });
		expect(await applyRequest(h.ctx, req)).toBeNull();
		expect(h.db.collection(REQUESTS_DONE).rows()).toHaveLength(1);
	});

	it('a request for a run the floor does not hold is answered, not applied', async () => {
		expect(await applyRequest(h.ctx, { _id: 'req2', runId: 'nope', action: 'stop' })).toBe('Run Not On The Floor');
	});

	it('a reclaimed scope is dropped', async () => {
		const v = await start(h, true);
		await applyRequests(h.ctx, { reclaimed: [`run:${v._id}`] });
		expect((await getOwned(h.db, v._id))!.lease.lostReason).toBe('Reclaimed From Floor');
	});
});

describe('Sessions (Option B)', () => {
	const expires = () => new Date(Date.now() + 3_600_000);
	const good = (expiresAt = expires()) => ({ session: { _id: 'x', userId: 'u1', expiresAt }, user: { _id: 'u1', username: 'alice', passwordHash: 'secret', isActive: true } }) as any;
	const none = { session: null, user: null } as any;

	it('a session the cloud vouched for is kept without password fields', async () => {
		const r = await validateOnFloor(h.db, 'tok', async () => good(), true);
		expect(r.user).toBeTruthy();
		const row = await h.db.collection(SESSIONS).findOne({ _id: sessionIdOf('tok') });
		expect(row!.user.username).toBe('alice');
		expect(row!.user.passwordHash).toBeUndefined();
		expect(JSON.stringify(row)).not.toContain('secret');
		expect(keptUser({ password: 'a', passwordHash: 'b', name: 'c' })).toEqual({ name: 'c' });
	});

	it('offline: the kept session is used and the cloud is not asked', async () => {
		await validateOnFloor(h.db, 'tok', async () => good(), true);
		const cloud = vi.fn(async () => good());
		const r = await validateOnFloor(h.db, 'tok', cloud, false);
		expect(cloud).not.toHaveBeenCalled();
		expect((r.session as any).keptOnFloor).toBe(true);
		expect(r.user!.username).toBe('alice');
	});

	it('the cloud failing falls back to the kept session; an unknown token still fails', async () => {
		await validateOnFloor(h.db, 'tok', async () => good(), true);
		const down = async () => {
			throw new Error('ENOTFOUND');
		};
		expect((await validateOnFloor(h.db, 'tok', down, true)).user!.username).toBe('alice');
		await expect(validateOnFloor(h.db, 'other', down, true)).rejects.toThrow('ENOTFOUND');
	});

	it('a session the cloud refuses or that expired is not used offline (no new logins offline)', async () => {
		await validateOnFloor(h.db, 'tok', async () => good(), true);
		await validateOnFloor(h.db, 'tok', async () => none, true);
		expect(await h.db.collection(SESSIONS).findOne({ _id: sessionIdOf('tok') })).toBeNull();
		const cloud = vi.fn(async () => none);
		await validateOnFloor(h.db, 'old', async () => good(new Date(Date.now() + 1000)), true);
		const r = await validateOnFloor(h.db, 'old', cloud, false, new Date(Date.now() + 60_000));
		expect(cloud).toHaveBeenCalled();
		expect(r.user).toBeNull();
	});
});

describe('Off switch', () => {
	it('Phase 3 needs the floor role, the local database and FLOOR_OWNS_RUNS=1', () => {
		const base = { BIMS_ROLE: 'floor', FLOOR_MONGODB_URI: 'mongodb://127.0.0.1:27017/?replicaSet=floor' };
		expect(floorRunsEnabled({ ...base, FLOOR_OWNS_RUNS: '1' })).toBe(true);
		expect(floorRunsEnabled(base)).toBe(false);
		expect(floorRunsEnabled({ ...base, FLOOR_OWNS_RUNS: 'true' })).toBe(false);
		expect(floorRunsEnabled({ FLOOR_OWNS_RUNS: '1', FLOOR_MONGODB_URI: base.FLOOR_MONGODB_URI })).toBe(false);
		expect(floorRunsEnabled({ ...base, FLOOR_OWNS_RUNS: '1', VERCEL: '1' })).toBe(false);
		expect(floorEnabled(base)).toBe(true);
		expect(floorConfig(base)!.ownsRuns).toBe(false);
		// PRD 01 R14: no fallback to the agent key.
		expect(floorConfig({ ...base, AGENT_API_KEY: 'a' })!.syncKey).toBe('');
		expect(floorConfig({ ...base, AGENT_API_KEY: 'a', FLOOR_SYNC_KEY: 's' })!.syncKey).toBe('s');
	});

	it('Phase 2 entries go to the step runner routes as before', async () => {
		const send = cloudSender(h.cloud, 'imac');
		const entry = (kind: string, epoch?: number) => ({ _id: 'e', seq: 1, scope: 'run:r1', kind, schemaVersion: SCHEMA_VERSION, epoch, payload: { deviceId: DEV, runId: 'r1', events: [], cart: 1, barcode: 'b' } }) as any;
		h.answer = { status: 200, body: { accepted: 0, decision: 'fill' } };
		await send(entry('runner_events'));
		await send(entry('cart_check', 0));
		expect(h.calls.map((c) => c.url)).toEqual(['https://cloud.test/api/agent/step-runner/events', 'https://cloud.test/api/agent/step-runner/check-cart']);
		expect(h.calls[0].headers['x-agent-api-key']).toBe('agent');
		h.answer = { status: 200, body: { results: [{ seq: 1, status: 'applied' }] } };
		await send(entry('runner_events', 1));
		expect(h.calls.at(-1)!.url).toBe('https://cloud.test/api/agent/floor/sync');
	});

	it('without FLOOR_OWNS_RUNS the page functions do nothing', async () => {
		const live = vi.fn(async () => 'live');
		expect(await floorCached('k', live)).toBe('live');
		expect(live).toHaveBeenCalledOnce();
		expect(await floorCloudDown()).toBe(false);
		expect(await floorStepPanel(ROBOT)).toBeNull();
		expect(await floorStepRun('r1')).toBeNull();
		expect(await floorControl(USER, 'r1', 'pause')).toBeNull();
		expect(await floorStart(USER, null, { carts: 1, tiprackRefilled: false }, { liveRobotId: async () => ROBOT, requireWax: () => {} })).toBeNull();
	});
});

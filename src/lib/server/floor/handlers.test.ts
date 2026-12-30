/**
 * The step runner routes on the floor (LOCAL-FIRST-1-C, Phase 2): answers from
 * the mirror, the outbox and the heartbeat relay, and the fall back to today's
 * behaviour (null) whenever the floor is not ready.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';
import * as h from './handlers';
import { Outbox, OUTBOX, enqueueEvents, type SendResult } from './outbox';
import { HeartbeatRelay, HEARTBEATS } from './heartbeat';
import { CloudClient } from './cloud';
import { StepProgramError } from '$lib/server/step-program/service';
import { FakeFloorDb } from './__tests__/fake-floor-db';

const DEV = 'ot2-b07-steprunner';

interface Harness {
	db: FakeFloorDb;
	rt: h.FloorRuntime & { ready: boolean; connected: boolean };
	cloudCalls: { url: string; body: unknown }[];
	cloudAnswer: { status: number; body: unknown };
}

function harness(): Harness {
	const db = new FakeFloorDb();
	const cloudCalls: { url: string; body: unknown }[] = [];
	const hz = { cloudAnswer: { status: 200, body: {} as unknown } } as Harness;
	const cloud = new CloudClient({ cloudUrl: 'https://cloud.test', agentKey: 'k' }, async (url, init) => {
		cloudCalls.push({ url, body: init.body ? JSON.parse(String(init.body)) : null });
		const a = hz.cloudAnswer;
		return new Response(a.status === 204 ? null : JSON.stringify(a.body), { status: a.status });
	});
	const events = new EventEmitter();
	const rt = {
		ready: true,
		connected: true,
		local: () => (rt.connected ? db : null),
		mirror: { ready: () => rt.ready, events },
		outbox: new Outbox(db, async (): Promise<SendResult> => ({ ok: true })),
		heartbeats: new HeartbeatRelay(cloud),
		cloud
	};
	return Object.assign(hz, { db, rt, cloudCalls });
}

const run = (over: Record<string, unknown> = {}) => ({
	_id: 'r1',
	deviceId: DEV,
	status: 'running',
	carts: 4,
	fluid: 'wax',
	waxRunId: 'w1',
	cartOutcomes: [],
	control: [],
	createdAt: new Date('2026-12-11T09:00:00Z'),
	...over
});

let H: Harness;
beforeEach(async () => {
	H = harness();
	await H.rt.outbox!.refreshPending();
});

const body = async (r: Response | null) => (r && r.status !== 204 ? r.json() : null);

describe('fallback: not ready means today’s behaviour', () => {
	it('every read route answers null while the mirror is not ready', async () => {
		H.rt.ready = false;
		await H.db.collection('step_program_runs').insertOne(run({ status: 'queued' }));
		expect(await h.assignment(H.rt, DEV, 0)).toBeNull();
		expect(await h.control(H.rt, DEV, 'r1', 0, 0)).toBeNull();
		expect(await h.checkCart(H.rt, DEV, 'r1', 1, 'B1')).toBeNull();
		expect(await h.heartbeat(H.rt, DEV, { deviceId: DEV, state: 'idle' })).toBeNull();
		expect(H.cloudCalls).toHaveLength(0);
	});

	it('every route answers null while the local database is down', async () => {
		H.rt.connected = false;
		expect(await h.assignment(H.rt, DEV, 0)).toBeNull();
		expect(await h.control(H.rt, DEV, 'r1', 0, 0)).toBeNull();
		expect(await h.checkCart(H.rt, DEV, 'r1', 1, 'B1')).toBeNull();
		expect(await h.heartbeat(H.rt, DEV, {})).toBeNull();
		expect(await h.events(H.rt, DEV, 'r1', [{ seq: 1, kind: 'note' }])).toBeNull();
	});

	it('events of a run with entries still in the outbox are refused (503), never sent around them', async () => {
		await enqueueEvents(H.db, DEV, 'r1', [{ seq: 1 }]);
		await H.rt.outbox!.refreshPending();
		H.rt.connected = false;
		await expect(h.events(H.rt, DEV, 'r1', [{ seq: 2, kind: 'note' }])).rejects.toMatchObject({ status: 503 });
		await expect(h.events(H.rt, DEV, 'r1', [{ seq: 2, kind: 'note' }])).rejects.toBeInstanceOf(StepProgramError);
		expect(await h.events(H.rt, DEV, 'other', [{ seq: 1, kind: 'note' }])).toBeNull();
	});

	it('a run not in the mirror, another device’s run or a bad request goes to the cloud', async () => {
		await H.db.collection('step_program_runs').insertOne(run({ deviceId: 'ot2-b14-steprunner' }));
		expect(await h.control(H.rt, DEV, 'missing', 0, 0)).toBeNull();
		expect(await h.control(H.rt, DEV, 'r1', 0, 0)).toBeNull();
		expect(await h.checkCart(H.rt, DEV, 'r1', 1, 'B1')).toBeNull();
		expect(await h.assignment(H.rt, 'not-a-runner', 0)).toBeNull();
		expect(await h.events(H.rt, DEV, 'r1', 'nope')).toBeNull();
	});
});

describe('assignment', () => {
	it('answers 204 from the mirror while nothing is queued, without the cloud', async () => {
		const r = await h.assignment(H.rt, DEV, 0);
		expect(r?.status).toBe(204);
		expect(H.cloudCalls).toHaveLength(0);
	});

	it('a queued run in the mirror is handed out by the cloud', async () => {
		await H.db.collection('step_program_runs').insertOne(run({ status: 'queued' }));
		H.cloudAnswer = { status: 200, body: { runId: 'r1', stamp: 's' } };
		const r = await h.assignment(H.rt, DEV, 20_000);
		expect(await body(r)).toEqual({ runId: 'r1', stamp: 's' });
		expect(H.cloudCalls[0].url).toBe(`https://cloud.test/api/agent/step-runner/assignment?deviceId=${DEV}&waitMs=0`);
	});

	it('wakes on a mirror change while waiting', async () => {
		const p = h.assignment(H.rt, DEV, 20_000);
		await new Promise((r) => setTimeout(r, 20));
		await H.db.collection('step_program_runs').insertOne(run({ status: 'queued' }));
		H.rt.mirror!.events.emit('change', 'step_program_runs');
		H.cloudAnswer = { status: 204, body: null };
		const t0 = Date.now();
		expect((await p)?.status).toBe(204);
		expect(Date.now() - t0).toBeLessThan(1_000);
		expect(H.cloudCalls).toHaveLength(1);
	});

	it('the cloud unreachable at hand-out falls back', async () => {
		await H.db.collection('step_program_runs').insertOne(run({ status: 'queued' }));
		H.cloudAnswer = { status: 503, body: { error: 'down' } };
		expect(await h.assignment(H.rt, DEV, 0)).toBeNull();
	});
});

describe('control', () => {
	it('answers the newest control after `after` from the mirror', async () => {
		await H.db.collection('step_program_runs').insertOne(
			run({
				control: [
					{ seq: 1, action: 'pause' },
					{ seq: 2, action: 'resume' }
				]
			})
		);
		expect(await body(await h.control(H.rt, DEV, 'r1', 0, 0))).toEqual({ seq: 2, action: 'resume' });
		expect((await h.control(H.rt, DEV, 'r1', 2, 0))?.status).toBe(204);
		expect(H.cloudCalls).toHaveLength(0);
	});

	it('a run that leaves the mirror while waiting has ended: 204', async () => {
		await H.db.collection('step_program_runs').insertOne(run());
		const p = h.control(H.rt, DEV, 'r1', 0, 20_000);
		await new Promise((r) => setTimeout(r, 20));
		await H.db.collection('step_program_runs').deleteOne({ _id: 'r1' });
		H.rt.mirror!.events.emit('change', 'step_program_runs');
		expect((await p)?.status).toBe(204);
	});
});

describe('check-cart', () => {
	beforeEach(async () => {
		await H.db.collection('step_program_runs').insertOne(run());
		await H.db.collection('cartridge_records').insertOne({ _id: 'B1', status: 'backing' });
	});

	it('a backed cart fills from the mirror; the decision is recorded and queued for the cloud', async () => {
		expect(await body(await h.checkCart(H.rt, DEV, 'r1', 1, ' B1 '))).toEqual({ decision: 'fill', reason: null });
		const [entry] = H.db.collection(OUTBOX).rows();
		expect(entry).toMatchObject({ kind: 'cart_check', scope: 'run:r1', payload: { deviceId: DEV, runId: 'r1', cart: 1, barcode: 'B1', decision: 'fill' } });
		expect(H.rt.outbox!.hasPending('run:r1')).toBe(true);
	});

	it('the first answer stands; a different barcode for the same cart is skipped', async () => {
		await h.checkCart(H.rt, DEV, 'r1', 1, 'B1');
		expect(await body(await h.checkCart(H.rt, DEV, 'r1', 1, 'B1'))).toEqual({ decision: 'fill', reason: null });
		expect(await body(await h.checkCart(H.rt, DEV, 'r1', 1, 'B2'))).toEqual({ decision: 'skip', reason: 'Barcode Changed Since The First Check' });
		expect(H.db.collection(OUTBOX).rows()).toHaveLength(1);
	});

	it('a cart the cloud already decided answers the cloud’s decision', async () => {
		await H.db.collection('step_program_runs').deleteOne({ _id: 'r1' });
		await H.db.collection('step_program_runs').insertOne(run({ cartOutcomes: [{ cart: 1, barcode: 'B1', decision: 'skip', reason: 'Why', decidedAt: new Date() }] }));
		expect(await body(await h.checkCart(H.rt, DEV, 'r1', 1, 'B1'))).toEqual({ decision: 'skip', reason: 'Why' });
		expect(H.db.collection(OUTBOX).rows()).toHaveLength(0);
	});

	it('the same cart again on a later cart of the run is skipped with the cloud’s words', async () => {
		await h.checkCart(H.rt, DEV, 'r1', 1, 'B1');
		expect(await body(await h.checkCart(H.rt, DEV, 'r1', 2, 'B1'))).toEqual({
			decision: 'skip',
			reason: 'Cartridge B1 is at "wax_filling" — only backed carts (status backing) can be wax filled.'
		});
	});

	it('no barcode is a skip; Accept Any Barcode fills without a cart lookup', async () => {
		expect(await body(await h.checkCart(H.rt, DEV, 'r1', 3, ''))).toEqual({ decision: 'skip', reason: 'No Barcode Read' });
		await H.db.collection('step_program_runs').insertOne(run({ _id: 'r2', scanPresenceOnly: true }));
		expect(await body(await h.checkCart(H.rt, DEV, 'r2', 1, 'ANY'))).toEqual({ decision: 'fill', reason: null });
	});

	it('what only the cloud can word goes to the cloud: unknown or non-backed cart, a bucket refusal, a reagent run, an ended run', async () => {
		expect(await h.checkCart(H.rt, DEV, 'r1', 1, 'UNKNOWN')).toBeNull();
		await H.db.collection('bucket_cycles').insertOne({ _id: 'cy', status: 'open', stage: 'waxed', cartridgeIds: ['B1'] });
		expect(await h.checkCart(H.rt, DEV, 'r1', 1, 'B1')).toBeNull();
		await H.db.collection('step_program_runs').insertOne(run({ _id: 'r3', fluid: 'reagent', reagentRunId: 'rb' }));
		expect(await h.checkCart(H.rt, DEV, 'r3', 1, 'B1')).toBeNull();
		await H.db.collection('step_program_runs').insertOne(run({ _id: 'r4', status: 'completed' }));
		expect(await h.checkCart(H.rt, DEV, 'r4', 1, 'B1')).toBeNull();
		expect(await h.checkCart(H.rt, DEV, 'r1', 9, 'B1')).toBeNull();
		expect(H.db.collection(OUTBOX).rows()).toHaveLength(0);
	});
});

describe('heartbeat', () => {
	it('is stored locally, answered from the mirror, and one summary goes to the cloud', async () => {
		await H.db.collection('step_program_runs').insertOne(run({ control: [{ seq: 3, action: 'pause' }] }));
		H.cloudAnswer = { status: 200, body: { ok: true, cartRefresh: { runId: 'r1', hash: 'h' } } };
		const hb = { deviceId: DEV, state: 'running', runId: 'r1', run: { runId: 'r1', state: 'running', controlSeq: 2 } };
		const a = await body(await h.heartbeat(H.rt, DEV, hb));
		expect(a).toMatchObject({ ok: true, control: { runId: 'r1', seq: 3, action: 'pause' } });
		expect(H.db.collection(HEARTBEATS).rows()[0]).toMatchObject({ _id: DEV, body: hb });
		await vi.waitFor(() => expect(H.cloudCalls).toHaveLength(1));
		expect(H.cloudCalls[0]).toEqual({ url: 'https://cloud.test/api/agent/step-runner/heartbeat', body: hb });
		await new Promise((r) => setTimeout(r, 0));
		// The next heartbeat carries the cloud's cart list refresh, once; no new forward yet.
		expect(await body(await h.heartbeat(H.rt, DEV, hb))).toMatchObject({ cartRefresh: { runId: 'r1', hash: 'h' } });
		expect(await body(await h.heartbeat(H.rt, DEV, hb))).not.toHaveProperty('cartRefresh');
		expect(H.cloudCalls).toHaveLength(1);
	});
});

describe('HeartbeatRelay timing', () => {
	it('forwards at once on a change, then every 45 s idle and 20 s during a run', async () => {
		let now = 0;
		const sent: unknown[] = [];
		const cloud = { post: async (_r: string, b: unknown) => (sent.push(b), { status: 200, body: {}, error: null }) } as unknown as CloudClient;
		const r = new HeartbeatRelay(cloud, { now: () => now });
		const idle = { state: 'idle' };
		await r.offer(DEV, idle);
		now = 30_000;
		expect(r.offer(DEV, idle)).toBeNull();
		now = 45_000;
		await r.offer(DEV, idle);
		const running = { state: 'running', runId: 'r1', run: { state: 'running' } };
		now = 46_000;
		await r.offer(DEV, running); // a change
		now = 60_000;
		expect(r.offer(DEV, running)).toBeNull();
		now = 66_000;
		await r.offer(DEV, running);
		expect(sent).toHaveLength(4);
	});
});

describe('events', () => {
	it('stores the batch in the outbox and answers at once with the mirror’s control', async () => {
		await H.db.collection('step_program_runs').insertOne(run({ control: [{ seq: 1, action: 'stop' }] }));
		const r = await body(await h.events(H.rt, DEV, 'r1', [{ seq: 1, kind: 'note', at: 'x' }, { seq: 2, kind: 'note' }]));
		expect(r).toEqual({ accepted: 2, control: { seq: 1, action: 'stop' } });
		expect(await body(await h.events(H.rt, DEV, 'r1', [{ seq: 2, kind: 'note' }]))).toEqual({ accepted: 0, control: { seq: 1, action: 'stop' } });
		expect(H.db.collection(OUTBOX).rows()).toHaveLength(1);
		expect(H.cloudCalls).toHaveLength(0);
	});

	it('still queues while the mirror is cold (order matters more than the control)', async () => {
		H.rt.ready = false;
		expect(await body(await h.events(H.rt, DEV, 'r1', [{ seq: 1, kind: 'note' }]))).toEqual({ accepted: 1, control: null });
	});

	it('an outbox write failure with nothing queued for the run falls back', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		H.db.collection(OUTBOX).insertOne = async () => {
			throw new Error('down');
		};
		expect(await h.events(H.rt, DEV, 'r1', [{ seq: 1, kind: 'note' }])).toBeNull();
		warn.mockRestore();
	});
});

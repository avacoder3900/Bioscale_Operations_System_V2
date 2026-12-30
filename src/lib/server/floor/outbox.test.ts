/**
 * The floor outbox (LOCAL-FIRST-1-C, "Up: The Outbox"): seq from the counter in
 * the same transaction, dedupe on (runId, seq), forwarding in seq order, retry
 * with backoff, a 4xx parks its entry and stops its scope only, and the cloud
 * sender's mapping onto the existing runner routes.
 */
import { describe, it, expect, vi } from 'vitest';
import { enqueueEvents, addEntry, Outbox, OUTBOX, retryDelay, runScope, type OutboxEntry, type SendResult } from './outbox';
import { cloudSender } from './forward';
import { CloudClient, isPermanent } from './cloud';
import { SYNC_STATE } from './mirror';
import { FakeFloorDb } from './__tests__/fake-floor-db';

const evs = (...seqs: number[]) => seqs.map((seq) => ({ seq, kind: 'note', at: '2026-12-11T10:00:00Z' }));

function recorder(answer: (e: OutboxEntry) => SendResult = () => ({ ok: true })) {
	const sent: OutboxEntry[] = [];
	const send = vi.fn(async (e: OutboxEntry) => {
		sent.push(structuredClone(e));
		return answer(e);
	});
	return { sent, send };
}

describe('enqueueEvents', () => {
	it('takes the seq from the counter, one entry per batch, in one transaction', async () => {
		const db = new FakeFloorDb();
		const a = await enqueueEvents(db, 'ot2-b07-steprunner', 'r1', evs(1, 2, 3));
		const b = await enqueueEvents(db, 'ot2-b07-steprunner', 'r2', evs(1));
		expect(a).toEqual({ fresh: 3, seq: 1 });
		expect(b).toEqual({ fresh: 1, seq: 2 });
		expect(db.transactions).toBe(2);
		const rows = db.collection(OUTBOX).rows();
		expect(rows.map((r) => [r._id, r.seq, r.scope, r.kind, r.epoch, r.schemaVersion, r.status])).toEqual([
			[1, 1, 'run:r1', 'runner_events', 0, 1, 'pending'],
			[2, 2, 'run:r2', 'runner_events', 0, 1, 'pending']
		]);
		expect(rows[0].payload).toEqual({ deviceId: 'ot2-b07-steprunner', runId: 'r1', events: evs(1, 2, 3) });
		expect(rows[0].at).toBeInstanceOf(Date);
		expect((await db.collection(SYNC_STATE).findOne({ _id: 'outbox_seq' }))?.seq).toBe(2);
	});

	it('drops events already stored for the run (a runner retry), and adds no entry for none new', async () => {
		const db = new FakeFloorDb();
		await enqueueEvents(db, 'd', 'r1', evs(1, 2));
		expect(await enqueueEvents(db, 'd', 'r1', evs(1, 2, 3))).toEqual({ fresh: 1, seq: 2 });
		expect(await enqueueEvents(db, 'd', 'r1', evs(2, 3))).toEqual({ fresh: 0, seq: null });
		expect(db.collection(OUTBOX).rows().map((r) => r.payload.events.map((e: { seq: number }) => e.seq))).toEqual([[1, 2], [3]]);
	});

	it('a failed entry write rolls the counter and the event ids back', async () => {
		const db = new FakeFloorDb();
		const outbox = db.collection(OUTBOX);
		const insert = outbox.insertOne.bind(outbox);
		outbox.insertOne = async () => {
			throw new Error('disk full');
		};
		await expect(enqueueEvents(db, 'd', 'r1', evs(1))).rejects.toThrow('disk full');
		expect(db.collection(SYNC_STATE).rows()).toEqual([]);
		expect(db.collection('floor_event_ids').rows()).toEqual([]);
		outbox.insertOne = insert;
		expect(await enqueueEvents(db, 'd', 'r1', evs(1))).toEqual({ fresh: 1, seq: 1 });
	});
});

describe('Outbox forwarding', () => {
	it('sends in seq order, and never sends a sent entry again', async () => {
		const db = new FakeFloorDb();
		await enqueueEvents(db, 'd', 'r2', evs(1));
		await enqueueEvents(db, 'd', 'r1', evs(1));
		await enqueueEvents(db, 'd', 'r2', evs(2));
		const { sent, send } = recorder();
		const ob = new Outbox(db, send);
		expect(await ob.pass()).toBe('idle');
		expect(sent.map((e) => e.seq)).toEqual([1, 2, 3]);
		expect(await ob.pass()).toBe('idle');
		expect(send).toHaveBeenCalledTimes(3);
		expect(db.collection(OUTBOX).rows().every((r) => r.status === 'sent')).toBe(true);
		expect(await ob.uploadedThrough()).toBe(3);
		expect(ob.hasPending('run:r1')).toBe(false);
	});

	it('a transient failure stops the pass there and retries the same entry after a backoff', async () => {
		const db = new FakeFloorDb();
		await enqueueEvents(db, 'd', 'r1', evs(1));
		await enqueueEvents(db, 'd', 'r1', evs(2));
		let now = 1_000_000;
		let fail = true;
		const { sent, send } = recorder(() => (fail ? { ok: false, permanent: false, error: '503: busy' } : { ok: true }));
		const ob = new Outbox(db, send, { now: () => now });
		expect(await ob.pass()).toBe(retryDelay(0));
		expect(sent.map((e) => e.seq)).toEqual([1]);
		expect(await ob.uploadedThrough()).toBe(0);
		// Not due yet: nothing is sent.
		expect(await ob.pass()).toBe(retryDelay(0));
		expect(sent).toHaveLength(1);
		now += retryDelay(0);
		fail = false;
		expect(await ob.pass()).toBe('idle');
		expect(sent.map((e) => e.seq)).toEqual([1, 1, 2]);
		// The retry sends the same batch: the cloud dedupes on (runId, seq).
		expect(sent[1].payload).toEqual(sent[0].payload);
		expect((await ob.status()).lastForwardError).toContain('503');
	});

	it('the backoff doubles up to a minute', () => {
		expect([0, 1, 2, 3, 10].map(retryDelay)).toEqual([1000, 2000, 4000, 8000, 60000]);
	});

	it('a 4xx parks a runner_events entry and stops its scope only', async () => {
		const db = new FakeFloorDb();
		await enqueueEvents(db, 'd', 'bad', evs(1));
		await enqueueEvents(db, 'd', 'good', evs(1));
		await enqueueEvents(db, 'd', 'bad', evs(2));
		await enqueueEvents(db, 'd', 'good', evs(2));
		const { sent, send } = recorder((e) => (e.scope === 'run:bad' ? { ok: false, permanent: true, error: '404: Run Not Found' } : { ok: true }));
		const ob = new Outbox(db, send);
		await ob.pass();
		expect(sent.map((e) => `${e.scope}#${e.seq}`)).toEqual(['run:bad#1', 'run:good#2', 'run:good#4']);
		const rows = Object.fromEntries(db.collection(OUTBOX).rows().map((r) => [r.seq, r]));
		expect(rows[1]).toMatchObject({ status: 'parked', parkedReason: '404: Run Not Found', blocksScope: true });
		expect(rows[3].status).toBe('pending');
		expect(ob.hasPending(runScope('bad'))).toBe(true);
		expect(ob.hasPending(runScope('good'))).toBe(false);
		await ob.pass();
		expect(send).toHaveBeenCalledTimes(3);
		const st = await ob.status();
		expect(st).toMatchObject({ depth: 1, parked: 1, oldestUnsentSeq: 3, uploadedThrough: 2 });
	});

	it('a parked cart check is kept for review but does not stop its run', async () => {
		const db = new FakeFloorDb();
		await db.withTransaction((s) => addEntry(db, s, { scope: 'run:r1', kind: 'cart_check', payload: { cart: 1 } }));
		await enqueueEvents(db, 'd', 'r1', evs(1));
		const { sent, send } = recorder((e) => (e.kind === 'cart_check' ? { ok: false, permanent: true, error: '409: Run Not Active' } : { ok: true }));
		const ob = new Outbox(db, send);
		await ob.pass();
		expect(sent.map((e) => e.kind)).toEqual(['cart_check', 'runner_events']);
		expect(db.collection(OUTBOX).rows().map((r) => r.status)).toEqual(['parked', 'sent']);
	});

	it('pending scopes are unknown until read', async () => {
		const db = new FakeFloorDb();
		const ob = new Outbox(db, recorder().send);
		expect(ob.hasPending('run:x')).toBeNull();
		await ob.refreshPending();
		expect(ob.hasPending('run:x')).toBe(false);
		ob.added('run:x');
		expect(ob.hasPending('run:x')).toBe(true);
	});
});

describe('cloudSender', () => {
	function cloud(status: number, body: unknown) {
		const calls: { url: string; init: RequestInit }[] = [];
		const fetchImpl = async (url: string, init: RequestInit) => {
			calls.push({ url, init });
			return new Response(body === undefined ? null : JSON.stringify(body), { status });
		};
		return { calls, client: new CloudClient({ cloudUrl: 'https://cloud.test', agentKey: 'k123' }, fetchImpl) };
	}
	const entry = (kind: OutboxEntry['kind'], payload: Record<string, unknown>): OutboxEntry => ({
		_id: 7,
		seq: 7,
		at: new Date(),
		scope: 'run:r1',
		epoch: 0,
		kind,
		payload,
		schemaVersion: 1,
		status: 'pending',
		tries: 0,
		nextTryAt: null
	});

	it('sends runner_events to the unchanged events route with the agent key', async () => {
		const { calls, client } = cloud(200, { accepted: 2, control: null });
		const r = await cloudSender(client)(entry('runner_events', { deviceId: 'ot2-b07-steprunner', runId: 'r1', events: evs(1, 2) }));
		expect(r).toEqual({ ok: true, result: { accepted: 2 } });
		expect(calls[0].url).toBe('https://cloud.test/api/agent/step-runner/events');
		expect(calls[0].init.method).toBe('POST');
		expect((calls[0].init.headers as Record<string, string>)['x-agent-api-key']).toBe('k123');
		expect(JSON.parse(String(calls[0].init.body))).toEqual({ deviceId: 'ot2-b07-steprunner', runId: 'r1', events: evs(1, 2) });
	});

	it('sends cart_check to check-cart and records whether the cloud agrees', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const ok = cloud(200, { decision: 'fill', reason: null });
		expect(await cloudSender(ok.client)(entry('cart_check', { deviceId: 'd', runId: 'r1', cart: 2, barcode: 'B', decision: 'fill' }))).toEqual({
			ok: true,
			result: { decision: 'fill', reason: null, agrees: true }
		});
		expect(ok.calls[0].url).toBe('https://cloud.test/api/agent/step-runner/check-cart');
		expect(JSON.parse(String(ok.calls[0].init.body))).toEqual({ deviceId: 'd', runId: 'r1', cart: 2, barcode: 'B' });
		const differs = cloud(200, { decision: 'skip', reason: 'x' });
		expect(await cloudSender(differs.client)(entry('cart_check', { cart: 2, barcode: 'B', decision: 'fill' }))).toMatchObject({ ok: true, result: { agrees: false } });
		warn.mockRestore();
	});

	it('classifies answers: 4xx permanent except 401/408/429; 5xx and no answer transient', async () => {
		expect([400, 403, 404, 409, 422].map(isPermanent)).toEqual([true, true, true, true, true]);
		expect([401, 408, 429, 500, 503, null].map(isPermanent)).toEqual([false, false, false, false, false, false]);
		const r = await cloudSender(cloud(503, { error: 'Run End Still Being Recorded' }).client)(entry('runner_events', {}));
		expect(r).toEqual({ ok: false, permanent: false, error: '503: Run End Still Being Recorded' });
		const down = new CloudClient({ cloudUrl: 'https://cloud.test', agentKey: 'k' }, async () => {
			throw new Error('fetch failed');
		});
		expect(await cloudSender(down)(entry('runner_events', {}))).toEqual({ ok: false, permanent: false, error: 'No Answer: fetch failed' });
	});

	it('parks an entry of an unknown schema version or kind', async () => {
		const { client, calls } = cloud(200, {});
		expect(await cloudSender(client)({ ...entry('runner_events', {}), schemaVersion: 99 })).toMatchObject({ ok: false, permanent: true });
		expect(await cloudSender(client)(entry('mystery' as never, {}))).toMatchObject({ ok: false, permanent: true });
		expect(calls).toHaveLength(0);
	});
});

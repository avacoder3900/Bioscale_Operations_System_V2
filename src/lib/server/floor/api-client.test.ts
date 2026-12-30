/**
 * Floor Write API, floor side (2026-12-11): floorApi signs, posts, queues offline
 * (queueable only), and the outbox sends a queued call later with the same body.
 */
import { describe, it, expect, vi } from 'vitest';
import { floorApiWith, sendQueuedApi, NEEDS_INTERNET, NOT_QUEUEABLE, type ApiClientDeps } from './api-client';
import { cloudSender } from './forward';
import { CloudClient, type FetchLike } from './cloud';
import { addEntry, Outbox, OUTBOX, type OutboxEntry } from './outbox';
import { FakeFloorDb } from './__tests__/fake-floor-db';
import { generateFloorDeviceKey, verifyFloorApiSignature } from '$lib/server/floor-api/signing';

const NOW = Date.parse('2026-12-11T15:00:00Z');
const key = generateFloorDeviceKey('imac');
const actor = { sessionId: 'a'.repeat(64), userId: 'u1', username: 'alice' };
const CLOUD = 'https://bims.example';

type Sent = { url: string; init: RequestInit };

function fetcher(answer: (s: Sent) => Response | Promise<Response>) {
	const sent: Sent[] = [];
	const impl: FetchLike = async (url, init) => {
		sent.push({ url, init });
		return answer({ url, init });
	};
	return { sent, impl };
}

const jsonRes = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const down: FetchLike = async () => {
	throw new Error('fetch failed');
};

function deps(over: Partial<ApiClientDeps> = {}): ApiClientDeps {
	return { cloudUrl: CLOUD, key: () => key, now: () => NOW, isQueueable: (p) => p === 'logs.appendAudit', ...over };
}

describe('floorApi', () => {
	it('signs the call with the device key and returns the result', async () => {
		const f = fetcher(() => jsonRes(200, { ok: true, result: { id: 'x' } }));
		const r = await floorApiWith(deps({ fetchImpl: f.impl }), 'logs.appendAudit', { data: { tableName: 't_x', action: 'a' } }, { actor, requestId: 'req-0123456789' });
		expect(r).toEqual({ ok: true, result: { id: 'x' } });
		const { url, init } = f.sent[0];
		expect(url).toBe(`${CLOUD}/api/agent/floor/api/logs.appendAudit`);
		const headers = init.headers as Record<string, string>;
		const check = verifyFloorApiSignature(key.publicKey, (n) => headers[n] ?? '', { method: 'POST', url, body: String(init.body) }, NOW);
		expect(check).toEqual({ ok: true });
		expect(JSON.parse(String(init.body))).toEqual({
			requestId: 'req-0123456789',
			actor: { ...actor, at: new Date(NOW).toISOString() },
			data: { tableName: 't_x', action: 'a' }
		});
		expect(JSON.stringify(headers)).not.toContain(key.seed);
	});

	it('a refusal comes back as an error and is never queued', async () => {
		const enqueue = vi.fn(async () => 1);
		const f = fetcher(() => jsonRes(403, { ok: false, error: 'Forbidden' }));
		expect(await floorApiWith(deps({ fetchImpl: f.impl, enqueue }), 'logs.appendAudit', { data: {} }, { actor, queue: true })).toEqual({ ok: false, status: 403, error: 'Forbidden' });
		expect(enqueue).not.toHaveBeenCalled();
	});

	it('offline: a queueable permission is queued with its unsigned body', async () => {
		const enqueue = vi.fn(async (_p: { permission: string; bodyJson: string }) => 7);
		const r = await floorApiWith(deps({ fetchImpl: down, enqueue }), 'logs.appendAudit', { data: { a: 1 } }, { actor, queue: true, requestId: 'req-queued-0001' });
		expect(r).toEqual({ ok: true, queued: true, seq: 7, requestId: 'req-queued-0001' });
		const payload = enqueue.mock.calls[0][0];
		expect(payload.permission).toBe('logs.appendAudit');
		expect(JSON.parse(payload.bodyJson)).toMatchObject({ requestId: 'req-queued-0001', actor: { userId: 'u1', username: 'alice' } });
		expect(payload.bodyJson).not.toContain('x-floor-sig');
	});

	it('a 5xx counts as offline too', async () => {
		const enqueue = vi.fn(async () => 3);
		const f = fetcher(() => jsonRes(503, { error: 'Not Available' }));
		expect(await floorApiWith(deps({ fetchImpl: f.impl, enqueue }), 'logs.appendAudit', { data: {} }, { actor, queue: true })).toMatchObject({ ok: true, queued: true, seq: 3 });
	});

	it('offline: not queueable, or not asked to queue, is Needs The Internet / Not Queueable', async () => {
		const enqueue = vi.fn(async () => 1);
		expect(await floorApiWith(deps({ fetchImpl: down, enqueue }), 'runs.start', { data: {} }, { actor, queue: true })).toEqual({ ok: false, status: null, error: NOT_QUEUEABLE });
		expect(await floorApiWith(deps({ fetchImpl: down, enqueue }), 'logs.appendAudit', { data: {} }, { actor })).toEqual({ ok: false, status: null, error: NEEDS_INTERNET });
		expect(await floorApiWith(deps({ fetchImpl: down }), 'runs.start', { data: {} }, { actor })).toEqual({ ok: false, status: null, error: NEEDS_INTERNET });
		expect(enqueue).not.toHaveBeenCalled();
	});

	it('never sends to a plain http cloud', async () => {
		const f = fetcher(() => jsonRes(200, { ok: true }));
		const r = await floorApiWith(deps({ cloudUrl: 'http://bims.example', fetchImpl: f.impl }), 'logs.appendAudit', { data: {} }, { actor });
		expect(r).toMatchObject({ ok: false });
		expect(f.sent).toEqual([]);
	});
});

describe('queued api entries', () => {
	const payload = { permission: 'logs.appendAudit', bodyJson: JSON.stringify({ requestId: 'req-queued-0001', actor, data: {} }) };

	it('send the queued body unchanged with a fresh signature', async () => {
		const f = fetcher(() => jsonRes(200, { ok: true, result: { id: 'r' } }));
		expect(await sendQueuedApi({ cloudUrl: CLOUD, key: () => key, fetchImpl: f.impl, now: () => NOW + 3_600_000 }, payload)).toEqual({ ok: true, result: { result: { id: 'r' }, replayed: false } });
		expect(f.sent[0].init.body).toBe(payload.bodyJson);
		expect(Number((f.sent[0].init.headers as Record<string, string>)['x-floor-ts'])).toBe(Math.floor((NOW + 3_600_000) / 1000));
	});

	it('Session Expired and other refusals park; no answer, 401 Unauthorized and 5xx retry', async () => {
		const at = (status: number, error: string) => sendQueuedApi({ cloudUrl: CLOUD, key: () => key, fetchImpl: fetcher(() => jsonRes(status, { ok: false, error })).impl }, payload);
		expect(await at(401, 'Session Expired')).toMatchObject({ ok: false, permanent: true });
		expect(await at(409, 'Request Id Reused')).toMatchObject({ ok: false, permanent: true });
		expect(await at(401, 'Unauthorized')).toMatchObject({ ok: false, permanent: false });
		expect(await at(503, 'Not Available')).toMatchObject({ ok: false, permanent: false });
		expect(await sendQueuedApi({ cloudUrl: CLOUD, key: () => key, fetchImpl: down }, payload)).toMatchObject({ ok: false, permanent: false });
		expect(await sendQueuedApi({ cloudUrl: CLOUD, key: () => key }, {})).toMatchObject({ ok: false, permanent: true });
	});

	it('go through the outbox in seq order via the api sender', async () => {
		const db = new FakeFloorDb();
		await db.withTransaction(async (s) => {
			await addEntry(db, s, { scope: 'api', kind: 'api', payload });
			await addEntry(db, s, { scope: 'api', kind: 'api', payload: { ...payload, bodyJson: payload.bodyJson.replace('0001', '0002') } });
		});
		const order: string[] = [];
		const api = vi.fn(async (p: Record<string, unknown>) => {
			order.push(JSON.parse(String(p.bodyJson)).requestId);
			return { ok: true as const };
		});
		const send = cloudSender(new CloudClient({ cloudUrl: CLOUD, agentKey: 'k' }, down), 'imac', api);
		const outbox = new Outbox(db, send);
		await outbox.pass();
		expect(order).toEqual(['req-queued-0001', 'req-queued-0002']);
		expect(db.collection(OUTBOX).rows().map((r) => r.status)).toEqual(['sent', 'sent']);
	});

	it('without an api sender an api entry is parked, not lost', async () => {
		const send = cloudSender(new CloudClient({ cloudUrl: CLOUD, agentKey: 'k' }, down));
		const e = { _id: 1, seq: 1, at: new Date(), scope: 'api', epoch: 0, kind: 'api', payload, schemaVersion: 1, status: 'pending', tries: 0, nextTryAt: null } as OutboxEntry;
		expect(await send(e)).toMatchObject({ ok: false, permanent: true });
	});
});

/**
 * Floor Write API (2026-12-11): signature, device, nonce, permission, actor,
 * idempotency, strict schemas, rate limit, and the helpers' rules.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { z } from 'zod';
import { FakeModel } from './__tests__/fake-model';
import { FloorApiError, definePermission, type FloorPermission } from './define';
import { createFloorApiHandler, type FloorApiDeps, type FloorDeviceRow } from './handle';
import { createHelpers, type HelperCtx } from './helpers';
import { buildRegistry, getPermission, permissionNames } from './registry';
import { generateFloorDeviceKey, signFloorApiRequest, type FloorDeviceKeyFile } from './signing';
import { AuditLog as MockedAuditLog } from '../db/models/audit-log';
import { floorApiWith, sendQueuedApi } from '../floor/api-client';

vi.mock('../db/models/audit-log', async () => {
	const { FakeModel } = await import('./__tests__/fake-model');
	return { AuditLog: new FakeModel('audit_log') };
});

const AUDIT = MockedAuditLog as unknown as FakeModel;
const NOW = Date.parse('2026-12-11T15:00:00Z');
const SID = 'a'.repeat(64);
const OLD_SID = 'b'.repeat(64);
const BASE = 'https://bims.example';

// ── a world ─────────────────────────────────────────────────────────────────

function world(opts: { permissions?: string[]; perMin?: number; disabled?: boolean } = {}) {
	const key = generateFloorDeviceKey('imac');
	const devices = new Map<string, FloorDeviceRow>([
		['imac', { _id: 'imac', name: 'Lab iMac', publicKey: key.publicKey, keyId: key.keyId, permissions: opts.permissions ?? ['*'], disabledAt: opts.disabled ? new Date(NOW) : null }]
	]);
	const nonces = new Set<string>();
	const counts = new Map<string, number>();
	AUDIT.docs.clear();
	const History = new FakeModel('floor_api_history');
	const Request = new FakeModel('floor_api_requests');
	const Thing = new FakeModel('things', ['archivedAt', 'archivedBy']);
	Thing.docs.set('t1', { _id: 't1', note: 'old', count: 1 });
	const calls = { touch: 0 };

	const touch = definePermission({
		name: 'records.touchThing',
		group: 'records',
		queueable: false,
		rateLimit: { perMin: opts.perMin ?? 60 },
		target: 'required',
		schema: z.strictObject({ note: z.string().max(50) }),
		handler: async (ctx) => {
			calls.touch++;
			if (ctx.data.note === 'missing') throw new FloorApiError(404, 'Record Not Found');
			const r = await ctx.helpers.updateById(Thing, ctx.target!.id, { note: ctx.data.note });
			if (ctx.data.note === 'boom') throw new Error('after the write');
			return r;
		}
	});
	const perms = new Map<string, FloorPermission>([
		[touch.name, touch],
		['logs.appendAudit', getPermission('logs.appendAudit')!]
	]);

	const deps: FloorApiDeps = {
		getDevice: async (id) => devices.get(id) ?? null,
		takeNonce: async (k) => (nonces.has(k) ? false : (nonces.add(k), true)),
		counter: async (k) => {
			counts.set(k, (counts.get(k) ?? 0) + 1);
			return counts.get(k)!;
		},
		validateSession: async (id) => (id === SID ? { session: { _id: SID }, user: { _id: 'u1', username: 'alice' } } : { session: null, user: null }),
		findUser: async (id) => (id === 'u1' ? { _id: 'u1', username: 'alice' } : null),
		findRequest: async (id) => (Request.docs.get(id) as never) ?? null,
		transaction: async (fn) => {
			const snaps = [AUDIT, History, Request, Thing].map((m) => [m, m.snapshot()] as const);
			try {
				return await fn('session-1');
			} catch (e) {
				for (const [m, s] of snaps) m.restore(s);
				throw e;
			}
		},
		models: { AuditLog: AUDIT, History, Request },
		getPermission: (n) => perms.get(n),
		now: () => NOW,
		log: vi.fn()
	};
	const handle = createFloorApiHandler(deps);
	return { key, devices, deps, handle, History, Request, Thing, calls, nonces };
}

let seq = 0;
function call(
	key: Pick<FloorDeviceKeyFile, 'device' | 'keyId' | 'seed'>,
	permission: string,
	body: Record<string, unknown> | string,
	o: { nowMs?: number; nonce?: string; tamper?: (b: string) => string; headers?: Record<string, string> } = {}
): Request {
	const url = `${BASE}/api/agent/floor/api/${permission}`;
	const text = typeof body === 'string' ? body : JSON.stringify(body);
	const headers = signFloorApiRequest(key, { method: 'POST', url, body: text }, { nowMs: o.nowMs ?? NOW, nonce: o.nonce ?? `nonce-${++seq}-abcdefghijkl` });
	return new Request(url, { method: 'POST', headers: { ...headers, 'content-type': 'application/json', ...o.headers }, body: o.tamper ? o.tamper(text) : text });
}

const touchBody = (over: Record<string, unknown> = {}) => ({ requestId: `req-${++seq}-0123456789`, actor: { sessionId: SID }, target: { id: 't1' }, data: { note: 'new' }, ...over });
const auditBody = (over: Record<string, unknown> = {}) => ({
	requestId: `req-${++seq}-0123456789`,
	actor: { sessionId: SID },
	data: { tableName: 'robot_arm_runs', recordId: 'run1', action: 'note', details: { a: 1 } },
	...over
});

beforeEach(() => {
	seq = 0;
});

// ── signature and device ────────────────────────────────────────────────────

describe('signature and device', () => {
	it('a signed call from a registered device runs, audited as the session user', async () => {
		const w = world();
		const a = await w.handle(call(w.key, 'records.touchThing', touchBody()), 'records.touchThing');
		expect(a).toEqual({ status: 200, body: { ok: true, result: { id: 't1', changed: true } } });
		expect(w.Thing.docs.get('t1')!.note).toBe('new');
		const audit = AUDIT.rows();
		expect(audit).toHaveLength(1);
		expect(audit[0]).toMatchObject({ action: 'floor_api.records.touchThing', changedBy: 'alice', tableName: 'floor_api_requests', userAgent: 'floor:imac' });
		expect(audit[0].newData).toMatchObject({ device: 'imac', permission: 'records.touchThing', targetId: 't1', userId: 'u1', actorVerified: true });
		expect(JSON.stringify(audit)).not.toContain(SID);
	});

	it('a tampered body is refused', async () => {
		const w = world();
		const a = await w.handle(call(w.key, 'records.touchThing', touchBody(), { tamper: (b) => b.replace('new', 'evil') }), 'records.touchThing');
		expect(a).toEqual({ status: 401, body: { ok: false, error: 'Unauthorized' } });
		expect(w.Thing.docs.get('t1')!.note).toBe('old');
	});

	it('a signature for another path is refused', async () => {
		const w = world();
		const req = call(w.key, 'records.touchThing', touchBody());
		const moved = new Request(`${BASE}/api/agent/floor/api/logs.appendAudit`, { method: 'POST', headers: req.headers, body: await req.text() });
		expect((await w.handle(moved, 'logs.appendAudit')).status).toBe(401);
	});

	it('a stale timestamp is refused', async () => {
		const w = world();
		expect((await w.handle(call(w.key, 'records.touchThing', touchBody(), { nowMs: NOW - 120_000 }), 'records.touchThing')).status).toBe(401);
		expect((await w.handle(call(w.key, 'records.touchThing', touchBody(), { nowMs: NOW + 120_000 }), 'records.touchThing')).status).toBe(401);
		expect((await w.handle(call(w.key, 'records.touchThing', touchBody(), { nowMs: NOW - 50_000 }), 'records.touchThing')).status).toBe(200);
	});

	it('a replayed nonce is refused', async () => {
		const w = world();
		const body = touchBody();
		expect((await w.handle(call(w.key, 'records.touchThing', body, { nonce: 'same-nonce-0123456789' }), 'records.touchThing')).status).toBe(200);
		expect(await w.handle(call(w.key, 'records.touchThing', body, { nonce: 'same-nonce-0123456789' }), 'records.touchThing')).toEqual({ status: 401, body: { ok: false, error: 'Unauthorized' } });
	});

	it('an unknown device, a disabled one, or another key is refused with no detail', async () => {
		const w = world();
		const other = { ...generateFloorDeviceKey('mac2') };
		expect(await w.handle(call(other, 'records.touchThing', touchBody()), 'records.touchThing')).toEqual({ status: 401, body: { ok: false, error: 'Unauthorized' } });
		const stolenName = { ...generateFloorDeviceKey('imac') };
		expect((await w.handle(call(stolenName, 'records.touchThing', touchBody()), 'records.touchThing')).status).toBe(401);
		const off = world({ disabled: true });
		expect(await off.handle(call(off.key, 'records.touchThing', touchBody()), 'records.touchThing')).toEqual({ status: 401, body: { ok: false, error: 'Unauthorized' } });
		expect(off.Thing.docs.get('t1')!.note).toBe('old');
	});

	it('missing headers are refused, and the log line carries no key, signature or session', async () => {
		const w = world();
		const req = call(w.key, 'records.touchThing', touchBody());
		const bare = new Request(req.url, { method: 'POST', headers: { 'x-floor-device': 'imac' }, body: await req.clone().text() });
		expect((await w.handle(bare, 'records.touchThing')).status).toBe(401);
		await w.handle(call(w.key, 'records.touchThing', touchBody(), { tamper: (b) => b + ' ' }), 'records.touchThing');
		const lines = (w.deps.log as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
		expect(lines.some((l) => l.includes('refused (missing header) device=imac permission=records.touchThing'))).toBe(true);
		expect(lines.some((l) => l.includes('refused (bad signature)'))).toBe(true);
		const sig = req.headers.get('x-floor-sig')!;
		for (const l of lines) {
			expect(l).not.toContain(sig);
			expect(l).not.toContain(SID);
			expect(l).not.toContain(w.key.seed);
		}
	});

	it('a permission not in the device list is 403; an unknown one 404', async () => {
		const w = world({ permissions: ['logs.appendAudit'] });
		expect(await w.handle(call(w.key, 'records.touchThing', touchBody()), 'records.touchThing')).toEqual({ status: 403, body: { ok: false, error: 'Forbidden' } });
		expect(w.calls.touch).toBe(0);
		expect((await w.handle(call(w.key, 'records.nothing', touchBody()), 'records.nothing')).status).toBe(404);
		expect((await w.handle(call(w.key, 'logs.appendAudit', auditBody()), 'logs.appendAudit')).status).toBe(200);
	});

	it('a body over 64 KB is refused', async () => {
		const w = world();
		const big = JSON.stringify(touchBody({ data: { note: 'x'.repeat(70_000) } }));
		expect((await w.handle(call(w.key, 'records.touchThing', big), 'records.touchThing')).status).toBe(413);
	});

	it('rate limited per device and permission', async () => {
		const w = world({ perMin: 2 });
		expect((await w.handle(call(w.key, 'records.touchThing', touchBody()), 'records.touchThing')).status).toBe(200);
		expect((await w.handle(call(w.key, 'records.touchThing', touchBody()), 'records.touchThing')).status).toBe(200);
		const a = await w.handle(call(w.key, 'records.touchThing', touchBody()), 'records.touchThing');
		expect(a.status).toBe(429);
		expect(Number(a.headers?.['retry-after'])).toBeGreaterThan(0);
		expect((await w.handle(call(w.key, 'logs.appendAudit', auditBody()), 'logs.appendAudit')).status).toBe(200);
	});

	it('the rate limit fails open when its counter store is down', async () => {
		const w = world({ perMin: 1 });
		w.deps.counter = async () => {
			throw new Error('down');
		};
		const h = createFloorApiHandler(w.deps);
		expect((await h(call(w.key, 'records.touchThing', touchBody()), 'records.touchThing')).status).toBe(200);
		expect((await h(call(w.key, 'records.touchThing', touchBody()), 'records.touchThing')).status).toBe(200);
	});
});

// ── acting user ─────────────────────────────────────────────────────────────

describe('acting user', () => {
	it('a non-queueable permission refuses an expired session', async () => {
		const w = world();
		const body = touchBody({ actor: { sessionId: OLD_SID, userId: 'u1', username: 'alice', at: new Date(NOW - 60_000).toISOString() } });
		expect(await w.handle(call(w.key, 'records.touchThing', body), 'records.touchThing')).toEqual({ status: 401, body: { ok: false, error: 'Session Expired' } });
		expect(w.calls.touch).toBe(0);
	});

	it('a queueable permission takes the claimed user when the session ended, recorded unverified', async () => {
		const w = world();
		const at = new Date(NOW - 3_600_000).toISOString();
		const a = await w.handle(call(w.key, 'logs.appendAudit', auditBody({ actor: { sessionId: OLD_SID, userId: 'u1', username: 'alice', at } })), 'logs.appendAudit');
		expect(a.status).toBe(200);
		const perCall = AUDIT.rows().find((r) => r.action === 'floor_api.logs.appendAudit')!;
		expect(perCall.changedBy).toBe('alice');
		expect(perCall.newData).toMatchObject({ actorVerified: false, userId: 'u1' });
		expect(perCall.reason).toBe('Queued Request Sent After The Session Ended');
	});

	it('a queued claim must name a real user, its own username and a sane time', async () => {
		const w = world();
		const at = new Date(NOW - 60_000).toISOString();
		for (const actor of [
			{ sessionId: OLD_SID },
			{ sessionId: OLD_SID, userId: 'u1', username: 'mallory', at },
			{ sessionId: OLD_SID, userId: 'nobody', username: 'alice', at },
			{ sessionId: OLD_SID, userId: 'u1', username: 'alice', at: new Date(NOW + 3_600_000).toISOString() },
			{ sessionId: OLD_SID, userId: 'u1', username: 'alice', at: new Date(NOW - 30 * 86_400_000).toISOString() }
		]) {
			expect((await w.handle(call(w.key, 'logs.appendAudit', auditBody({ actor })), 'logs.appendAudit')).body).toEqual({ ok: false, error: 'Session Expired' });
		}
		expect(AUDIT.rows()).toEqual([]);
	});

	it('a live session wins over the claim, and a claim for another user is refused', async () => {
		const w = world();
		expect((await w.handle(call(w.key, 'records.touchThing', touchBody({ actor: { sessionId: SID, userId: 'u1', username: 'alice' } })), 'records.touchThing')).status).toBe(200);
		expect((await w.handle(call(w.key, 'records.touchThing', touchBody({ actor: { sessionId: SID, userId: 'u2', username: 'bob' } })), 'records.touchThing')).status).toBe(403);
	});
});

// ── envelope, schema, idempotency ───────────────────────────────────────────

describe('envelope and idempotency', () => {
	it('a repeated requestId returns the stored result without running again', async () => {
		const w = world();
		const body = touchBody();
		const first = await w.handle(call(w.key, 'records.touchThing', body), 'records.touchThing');
		const second = await w.handle(call(w.key, 'records.touchThing', body), 'records.touchThing');
		expect(first.body).toEqual({ ok: true, result: { id: 't1', changed: true } });
		expect(second.body).toEqual({ ok: true, result: { id: 't1', changed: true }, replayed: true });
		expect(w.calls.touch).toBe(1);
		expect(AUDIT.rows()).toHaveLength(1);
	});

	it('a requestId reused with other content is refused', async () => {
		const w = world();
		const body = touchBody();
		await w.handle(call(w.key, 'records.touchThing', body), 'records.touchThing');
		const a = await w.handle(call(w.key, 'records.touchThing', { ...body, data: { note: 'other' } }), 'records.touchThing');
		expect(a).toEqual({ status: 409, body: { ok: false, error: 'Request Id Reused' } });
	});

	it('data with an unknown key is refused (strict)', async () => {
		const w = world();
		const a = await w.handle(call(w.key, 'records.touchThing', touchBody({ data: { note: 'x', $where: '1' } })), 'records.touchThing');
		expect(a.status).toBe(400);
		expect((a.body as { error: string }).error).toMatch(/^Invalid Data: .*Not Allowed/);
		expect(w.calls.touch).toBe(0);
	});

	it('an envelope with an unknown key, a filter as target, or no requestId is refused', async () => {
		const w = world();
		expect((await w.handle(call(w.key, 'records.touchThing', touchBody({ filter: { status: 'open' } })), 'records.touchThing')).status).toBe(400);
		expect((await w.handle(call(w.key, 'records.touchThing', touchBody({ target: { id: { $ne: null } } })), 'records.touchThing')).status).toBe(400);
		expect((await w.handle(call(w.key, 'records.touchThing', touchBody({ requestId: undefined })), 'records.touchThing')).status).toBe(400);
		expect((await w.handle(call(w.key, 'records.touchThing', 'not json'), 'records.touchThing')).status).toBe(400);
	});

	it('target rules: required needs one, none refuses one', async () => {
		const w = world();
		expect((await w.handle(call(w.key, 'records.touchThing', touchBody({ target: undefined })), 'records.touchThing')).body).toEqual({ ok: false, error: 'Target Required' });
		expect((await w.handle(call(w.key, 'logs.appendAudit', auditBody({ target: { id: 'x1' } })), 'logs.appendAudit')).body).toEqual({ ok: false, error: 'Target Not Allowed' });
	});

	it('a handler refusal answers its status and writes nothing; a failure after a write rolls it back', async () => {
		const w = world();
		expect(await w.handle(call(w.key, 'records.touchThing', touchBody({ data: { note: 'missing' } })), 'records.touchThing')).toEqual({ status: 404, body: { ok: false, error: 'Record Not Found' } });
		const a = await w.handle(call(w.key, 'records.touchThing', touchBody({ data: { note: 'boom' } })), 'records.touchThing');
		expect(a).toEqual({ status: 500, body: { ok: false, error: 'Write Failed' } });
		expect(w.Thing.docs.get('t1')!.note).toBe('old');
		expect(w.History.rows()).toEqual([]);
		expect(w.Request.rows()).toEqual([]);
		expect(AUDIT.rows()).toEqual([]);
	});
});

// ── the example permission ─────────────────────────────────────────────────

describe('logs.appendAudit', () => {
	it('is registered, queueable, and appends one AuditLog row once per requestId', async () => {
		expect(permissionNames()).toContain('logs.appendAudit');
		expect(getPermission('logs.appendAudit')!.queueable).toBe(true);
		const w = world();
		const body = auditBody();
		const a = await w.handle(call(w.key, 'logs.appendAudit', body), 'logs.appendAudit');
		expect(a.body).toEqual({ ok: true, result: { id: `floor-api:${body.requestId}`, inserted: true } });
		const row = AUDIT.docs.get(`floor-api:${body.requestId}`)!;
		expect(row).toMatchObject({ tableName: 'robot_arm_runs', recordId: 'run1', action: 'note', newData: { a: 1 }, changedBy: 'alice', userAgent: 'floor:imac' });
		await w.handle(call(w.key, 'logs.appendAudit', body), 'logs.appendAudit');
		expect(AUDIT.rows().filter((r) => r.action === 'note')).toHaveLength(1);
	});

	it('refuses a bad table name and oversized details', async () => {
		const w = world();
		expect((await w.handle(call(w.key, 'logs.appendAudit', auditBody({ data: { tableName: 'Users;drop', action: 'x' } })), 'logs.appendAudit')).status).toBe(400);
		expect((await w.handle(call(w.key, 'logs.appendAudit', auditBody({ data: { tableName: 'x_y', action: 'x', details: { s: 'y'.repeat(20_000) } } })), 'logs.appendAudit')).status).toBe(400);
	});
});

// ── helpers ─────────────────────────────────────────────────────────────────

describe('helpers', () => {
	function helpers(operators: HelperCtx['operators'] = []) {
		const History = new FakeModel('floor_api_history');
		const Audit = new FakeModel('audit_log');
		const Thing = new FakeModel('things', ['archivedAt', 'archivedBy']);
		Thing.docs.set('t1', { _id: 't1', note: 'old', count: 1, tags: ['a'], nested: { x: 1, y: 2 } });
		const h = createHelpers({
			session: 's',
			device: 'imac',
			actor: { verified: true, userId: 'u1', username: 'alice' },
			requestId: 'req-0123456789',
			permission: 'records.touchThing',
			operators,
			now: new Date(NOW),
			AuditLog: Audit,
			History
		});
		return { h, History, Audit, Thing };
	}

	it('refuse anything but a plain id: no filters, no operators as ids', async () => {
		const { h, Thing } = helpers();
		for (const bad of [{ $ne: null }, { status: 'open' }, ['t1'], '', '$where', 't1 || true', 5]) {
			await expect(h.updateById(Thing, bad as never, { note: 'x' })).rejects.toMatchObject({ status: 400 });
			await expect(h.archiveById(Thing, bad as never)).rejects.toMatchObject({ status: 400 });
			await expect(h.findById(Thing, bad as never)).rejects.toMatchObject({ status: 400 });
		}
		await expect(h.insertOne(Thing, { _id: { $gt: '' } } as never)).rejects.toMatchObject({ status: 400 });
		await expect(h.insertOne(Thing, { note: 'no id' })).rejects.toMatchObject({ status: 400 });
		for (const f of Thing.filters) expect(Object.keys(f)).toEqual(['_id']);
		expect(Thing.docs.get('t1')!.note).toBe('old');
	});

	it('every filter a helper sends is { _id: <string> }', async () => {
		const { h, Thing } = helpers();
		await h.findById(Thing, 't1');
		await h.updateById(Thing, 't1', { note: 'x' });
		await h.insertOne(Thing, { _id: 't2', note: 'n' });
		await h.archiveById(Thing, 't2');
		expect(Thing.filters.length).toBeGreaterThan(4);
		for (const f of Thing.filters) {
			expect(Object.keys(f)).toEqual(['_id']);
			expect(typeof f._id).toBe('string');
		}
	});

	it('updateById keeps only the changed fields, before and after, in history', async () => {
		const { h, History, Thing } = helpers();
		expect(await h.updateById(Thing, 't1', { $set: { note: 'new', 'nested.x': 1, 'nested.y': 5 }, $inc: { count: 2 }, $addToSet: { tags: 'b' } })).toEqual({ id: 't1', changed: true });
		expect(Thing.docs.get('t1')).toMatchObject({ note: 'new', count: 3, tags: ['a', 'b'], nested: { x: 1, y: 5 } });
		const [row] = History.rows();
		expect(row).toMatchObject({
			collection: 'things',
			docId: 't1',
			op: 'update',
			before: { note: 'old', count: 1, tags: ['a'], nested: { y: 2 } },
			after: { note: 'new', count: 3, tags: ['a', 'b'], nested: { y: 5 } },
			requestId: 'req-0123456789',
			device: 'imac',
			permission: 'records.touchThing',
			actor: { userId: 'u1', username: 'alice', verified: true }
		});
		expect(await h.updateById(Thing, 't1', { note: 'new' })).toEqual({ id: 't1', changed: false });
		expect(History.rows()).toHaveLength(1);
	});

	it('updateById refuses undeclared operators, reserved fields, and a missing or archived record', async () => {
		const { h, Thing } = helpers();
		await expect(h.updateById(Thing, 't1', { $rename: { note: 'n' } })).rejects.toMatchObject({ status: 400 });
		await expect(h.updateById(Thing, 't1', { $unset: { note: '' } })).rejects.toMatchObject({ status: 400 });
		await expect(h.updateById(Thing, 't1', { $setOnInsert: { note: 'x' } })).rejects.toMatchObject({ status: 400 });
		await expect(h.updateById(Thing, 't1', { _id: 'x' })).rejects.toMatchObject({ status: 400 });
		await expect(h.updateById(Thing, 't1', { archivedAt: null })).rejects.toMatchObject({ status: 400 });
		await expect(h.updateById(Thing, 't1', { $set: { note: 'x' }, other: 1 })).rejects.toMatchObject({ status: 400 });
		await expect(h.updateById(Thing, 't1', {})).rejects.toMatchObject({ status: 400 });
		await expect(h.updateById(Thing, 'nope', { note: 'x' })).rejects.toMatchObject({ status: 404 });
		Thing.docs.get('t1')!.archivedAt = new Date(NOW);
		await expect(h.updateById(Thing, 't1', { note: 'x' })).rejects.toMatchObject({ status: 409 });
	});

	it('a declared operator is allowed for that permission only', async () => {
		const { h, Thing, History } = helpers(['$unset']);
		await h.updateById(Thing, 't1', { $unset: { note: '' } });
		expect(Thing.docs.get('t1')!.note).toBeUndefined();
		expect(History.rows()[0]).toMatchObject({ before: { note: 'old' }, after: { note: null } });
	});

	it('archiveById archives, never deletes, and keeps the prior state in history', async () => {
		const { h, Thing, History } = helpers();
		expect(await h.archiveById(Thing, 't1')).toEqual({ id: 't1', archived: true });
		expect(Thing.docs.get('t1')).toMatchObject({ note: 'old', archivedAt: new Date(NOW), archivedBy: { _id: 'u1', username: 'alice' } });
		expect(await h.archiveById(Thing, 't1')).toEqual({ id: 't1', archived: false });
		expect(History.rows()).toHaveLength(1);
		expect(History.rows()[0]).toMatchObject({ op: 'archive', before: { archivedAt: null } });
		expect(Thing.ops.some((o) => /delete|remove/i.test(o))).toBe(false);
		const NoArchive = new FakeModel('plain');
		NoArchive.docs.set('p1', { _id: 'p1' });
		await expect(h.archiveById(NoArchive, 'p1')).rejects.toThrow(/archivedAt/);
	});

	it('insertOne needs a fixed _id and inserts once', async () => {
		const { h, Thing } = helpers();
		expect(await h.insertOne(Thing, { _id: 'n1', note: 'a' })).toEqual({ id: 'n1', inserted: true });
		expect(await h.insertOne(Thing, { _id: 'n1', note: 'b' })).toEqual({ id: 'n1', inserted: false });
		expect(Thing.docs.get('n1')!.note).toBe('a');
		await expect(h.insertOne(Thing, { _id: 'n2', archivedAt: new Date() })).rejects.toMatchObject({ status: 400 });
		await expect(h.insertOne(Thing, { _id: 'n3', $set: {} })).rejects.toMatchObject({ status: 400 });
	});
});

// ── definitions and registry ────────────────────────────────────────────────

describe('definePermission and the registry', () => {
	const base = { group: 'logs' as const, queueable: false, rateLimit: { perMin: 10 }, schema: z.strictObject({}), handler: async () => null };

	it('refuses a loose schema, a bad name, a name outside its group, and an unknown operator', () => {
		expect(() => definePermission({ ...base, name: 'logs.loose', schema: z.object({ a: z.string() }) })).toThrow(/strictObject/);
		expect(() => definePermission({ ...base, name: 'logs.passthrough', schema: z.looseObject({}) })).toThrow(/strictObject/);
		expect(() => definePermission({ ...base, name: 'Logs Bad' })).toThrow(/name/);
		expect(() => definePermission({ ...base, name: 'runs.start' })).toThrow(/group/);
		expect(() => definePermission({ ...base, name: 'logs.x1', operators: ['$rename' as never] })).toThrow(/operator/);
		expect(() => definePermission({ ...base, name: 'logs.x2', rateLimit: { perMin: 0 } })).toThrow(/perMin/);
	});

	it('refuses a duplicate name and a permission filed in another group', () => {
		const p = definePermission({ ...base, name: 'logs.one' });
		expect(() => buildRegistry({ logs: [p, p] })).toThrow(/twice/);
		expect(() => buildRegistry({ runs: [p] })).toThrow(/filed/);
		expect(buildRegistry({ logs: [p] }).get('logs.one')).toBe(p);
	});
});

// ── floor client to cloud handler ──────────────────────────────────────────

describe('floor client against the cloud handler', () => {
	it('a call goes through; a queued one sent after its session ended is taken unverified, once', async () => {
		const w = world();
		let online = true;
		const fetchImpl = async (url: string, init: RequestInit) => {
			if (!online) throw new Error('fetch failed');
			const a = await w.handle(new Request(url, init), url.split('/').pop()!);
			return new Response(JSON.stringify(a.body), { status: a.status });
		};
		const d = { cloudUrl: BASE, key: () => w.key, fetchImpl, now: () => NOW, isQueueable: () => true };
		const data = { tableName: 'robot_arm_runs', action: 'note' };
		expect(await floorApiWith(d, 'logs.appendAudit', { data }, { actor: { sessionId: SID, userId: 'u1', username: 'alice' } })).toMatchObject({ ok: true, result: { inserted: true } });

		online = false;
		let queued: { permission: string; bodyJson: string } | null = null;
		const q = await floorApiWith({ ...d, enqueue: async (p) => ((queued = p), 1) }, 'logs.appendAudit', { data }, { actor: { sessionId: OLD_SID, userId: 'u1', username: 'alice' }, queue: true });
		expect(q).toMatchObject({ ok: true, queued: true });
		online = true;
		const sent = await sendQueuedApi(d, queued!);
		expect(sent).toMatchObject({ ok: true, result: { replayed: false } });
		expect(await sendQueuedApi(d, queued!)).toMatchObject({ ok: true, result: { replayed: true } });
		const perCall = AUDIT.rows().filter((r) => r.action === 'floor_api.logs.appendAudit');
		expect(perCall.map((r) => r.newData.actorVerified)).toEqual([true, false]);
	});
});

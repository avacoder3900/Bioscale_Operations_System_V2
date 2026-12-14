/**
 * Floor Write API wave 3, the framework: per-permission `audit: false`, the
 * per-permission body limit (maxBodyBytes), and restoreById / restore<Noun>.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { z } from 'zod';
import { FakeModel } from './__tests__/fake-model';
import { DEFAULT_MAX_BODY_BYTES, MAX_BODY_BYTES_CAP, definePermission, maxBodyBytesOf, type FloorPermission } from './define';
import { createFloorApiHandler, readBodyUpTo, type FloorApiDeps, type FloorDeviceRow } from './handle';
import { createHelpers, MAX_RESTORE_ENTRIES } from './helpers';
import { recordPermissions } from './record-permissions';
import { getPermission, permissionNames } from './registry';
import { generateFloorDeviceKey, signFloorApiRequest } from './signing';

const NOW = Date.parse('2026-12-11T15:00:00Z');
const SID = 'a'.repeat(64);
const BASE = 'https://bims.example';
let seq = 0;

// ── a world with the permissions given ──────────────────────────────────────

function world(perms: FloorPermission[], seed: (m: { Thing: FakeModel; Trash: FakeModel }) => void = () => {}) {
	const key = generateFloorDeviceKey('imac');
	const device: FloorDeviceRow = { _id: 'imac', name: 'Lab iMac', publicKey: key.publicKey, keyId: key.keyId, permissions: ['*'], disabledAt: null };
	const nonces = new Set<string>();
	const AuditLog = new FakeModel('audit_log');
	const History = new FakeModel('floor_api_history');
	const Requests = new FakeModel('floor_api_requests');
	const Thing = new FakeModel('things', ['archivedAt', 'archivedBy', 'status']);
	const Trash = new FakeModel('robot_arm_archive_entries', ['itemId', 'restoredAt', 'restoredBy', 'purgedAt', 'archivedAt', 'archivedBy']);
	seed({ Thing, Trash });
	const byName = new Map(perms.map((p) => [p.name, p]));
	const deps: FloorApiDeps = {
		getDevice: async (id) => (id === 'imac' ? device : null),
		takeNonce: async (k) => (nonces.has(k) ? false : (nonces.add(k), true)),
		counter: async () => 1,
		validateSession: async (id) => (id === SID ? { session: { _id: SID }, user: { _id: 'u1', username: 'alice' } } : { session: null, user: null }),
		findUser: async () => null,
		findRequest: async (id) => (Requests.docs.get(id) as never) ?? null,
		transaction: async (fn) => {
			const snaps = [AuditLog, History, Requests, Thing, Trash].map((m) => [m, m.snapshot()] as const);
			try {
				return await fn('session-1');
			} catch (e) {
				for (const [m, s] of snaps) m.restore(s);
				throw e;
			}
		},
		models: { AuditLog, History, Request: Requests },
		getPermission: (n) => byName.get(n),
		now: () => NOW,
		log: vi.fn()
	};
	const handle = createFloorApiHandler(deps);
	function send(permission: string, data: unknown, o: { target?: string; nonce?: string; body?: string; stream?: boolean } = {}) {
		const body =
			o.body ??
			JSON.stringify({ requestId: `req-${++seq}-0123456789`, actor: { sessionId: SID }, ...(o.target ? { target: { id: o.target } } : {}), data });
		const url = `${BASE}/api/agent/floor/api/${permission}`;
		const headers = signFloorApiRequest(key, { method: 'POST', url, body }, { nowMs: NOW, nonce: o.nonce ?? `nonce-${++seq}-abcdefghijkl` });
		// stream: no content-length, the body as a stream (a client that does not say how long it is).
		const init: RequestInit & { duplex?: string } = o.stream
			? { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: new Blob([body]).stream(), duplex: 'half' }
			: { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body };
		return handle(new Request(url, init), permission);
	}
	return { send, AuditLog, History, Requests, Thing, Trash };
}

beforeEach(() => {
	seq = 0;
});

const base = { group: 'records' as const, queueable: false, rateLimit: { perMin: 60 }, target: 'none' as const };

// ── a) audit: false ─────────────────────────────────────────────────────────

describe('audit: false', () => {
	const quiet = definePermission({
		...base,
		name: 'records.quietThing',
		audit: false,
		schema: z.strictObject({ n: z.number() }),
		handler: async (ctx) => ctx.helpers.insertOne(new FakeModel('x'), { _id: `q${ctx.data.n}` })
	});
	const loud = definePermission({ ...base, name: 'records.loudThing', schema: z.strictObject({ n: z.number() }), handler: async () => ({ ok: 1 }) });

	it('defaults to on; false only when the permission says so', () => {
		expect(loud.audit).toBe(true);
		expect(quiet.audit).toBe(false);
		expect(() => definePermission({ ...base, name: 'records.badAudit', audit: 'no' as never, schema: z.strictObject({}), handler: async () => null })).toThrow(/audit/);
	});

	it('writes no per-call AuditLog row, but keeps the stored result, the nonce and the replay rules', async () => {
		const w = world([quiet, loud]);
		const a = await w.send('records.quietThing', { n: 1 });
		expect(a.status).toBe(200);
		expect(w.AuditLog.rows()).toHaveLength(0);
		expect(w.Requests.rows()).toHaveLength(1);
		// The same nonce again is refused, exactly as for an audited permission.
		expect((await w.send('records.quietThing', { n: 2 }, { nonce: 'nonce-same-abcdefghijkl' })).status).toBe(200);
		expect((await w.send('records.quietThing', { n: 3 }, { nonce: 'nonce-same-abcdefghijkl' })).status).toBe(401);
		// An audited one still writes its row.
		expect((await w.send('records.loudThing', { n: 1 })).status).toBe(200);
		expect(w.AuditLog.rows().map((r) => r.action)).toEqual(['floor_api.records.loudThing']);
	});

	it('motion.floorHeartbeat is the one permission with audit off; every other one audits', () => {
		expect(getPermission('motion.floorHeartbeat')?.audit).toBe(false);
		const quietOnes = permissionNames().filter((n) => getPermission(n)?.audit === false);
		expect(quietOnes).toEqual(['motion.floorHeartbeat']);
		// Its rate limit and its non-queueable flag are unchanged.
		expect(getPermission('motion.floorHeartbeat')).toMatchObject({ queueable: false, rateLimit: { perMin: 4 } });
	});

	it('a permission object made before wave 3 (no audit field) is audited', async () => {
		const legacy = { ...loud, name: 'records.oldShape' } as Record<string, unknown>;
		delete legacy.audit;
		delete legacy.maxBodyBytes;
		const w = world([legacy as unknown as FloorPermission]);
		expect((await w.send('records.oldShape', { n: 1 })).status).toBe(200);
		expect(w.AuditLog.rows()).toHaveLength(1);
	});
});

// ── c) maxBodyBytes ─────────────────────────────────────────────────────────

describe('maxBodyBytes', () => {
	const echo = (name: string, maxBodyBytes?: number) =>
		definePermission({ ...base, name, ...(maxBodyBytes ? { maxBodyBytes } : {}), schema: z.strictObject({ s: z.string() }), handler: async (ctx) => ({ len: ctx.data.s.length }) });

	it('defaults to 64 KB; a permission may name more, never over 1 MB', () => {
		expect(DEFAULT_MAX_BODY_BYTES).toBe(65_536);
		expect(MAX_BODY_BYTES_CAP).toBe(1_048_576);
		expect(echo('records.plain').maxBodyBytes).toBe(DEFAULT_MAX_BODY_BYTES);
		expect(echo('records.big', 512 * 1024).maxBodyBytes).toBe(512 * 1024);
		expect(() => echo('records.tooBig', MAX_BODY_BYTES_CAP + 1)).toThrow(/maxBodyBytes/);
		expect(() => echo('records.tooSmall', 10)).toThrow(/maxBodyBytes/);
		expect(() => echo('records.notInt', 2048.5)).toThrow(/maxBodyBytes/);
		// Read back: capped, and the default for an object with none (or a junk value).
		expect(maxBodyBytesOf({ maxBodyBytes: 10 * MAX_BODY_BYTES_CAP })).toBe(MAX_BODY_BYTES_CAP);
		expect(maxBodyBytesOf({})).toBe(DEFAULT_MAX_BODY_BYTES);
		expect(maxBodyBytesOf(undefined)).toBe(DEFAULT_MAX_BODY_BYTES);
		expect(maxBodyBytesOf({ maxBodyBytes: -1 })).toBe(DEFAULT_MAX_BODY_BYTES);
	});

	it('the handler takes a body up to the permission limit and refuses one over it with 413', async () => {
		const w = world([echo('records.plain'), echo('records.big', 256 * 1024)]);
		const s100k = 'x'.repeat(100_000);
		expect((await w.send('records.plain', { s: s100k })).status).toBe(413);
		const ok = await w.send('records.big', { s: s100k });
		expect(ok).toMatchObject({ status: 200, body: { ok: true, result: { len: 100_000 } } });
		expect((await w.send('records.big', { s: 'x'.repeat(300_000) })).status).toBe(413);
		// An unknown permission gets the default limit (then its own 404 once signed).
		expect((await w.send('records.nothing', { s: s100k })).status).toBe(413);
		expect((await w.send('records.nothing', { s: 'x' })).status).toBe(404);
	});

	it('a streamed body with no content-length is cut off at the limit', async () => {
		const w = world([echo('records.plain')]);
		expect((await w.send('records.plain', { s: 'x'.repeat(70_000) }, { stream: true })).status).toBe(413);
		expect((await w.send('records.plain', { s: 'small' }, { stream: true })).status).toBe(200);
		const r = new Request(BASE, { method: 'POST', body: new Blob(['y'.repeat(5000)]).stream(), duplex: 'half' } as RequestInit);
		expect(await readBodyUpTo(r, 4096)).toBeNull();
		expect((await readBodyUpTo(new Request(BASE, { method: 'POST', body: 'abc' }), 4096))?.byteLength).toBe(3);
	});
});

// ── updateById's sacred annotation opt-in ───────────────────────────────────

describe('updateById allowFinalized', () => {
	it('passes the sacred opt-in only when the permission asks for it', async () => {
		const Run = new FakeModel('reagent_batch_records');
		Run.docs.set('r1', { _id: 'r1', note: 'a' });
		const h = createHelpers({
			session: 's',
			device: 'imac',
			actor: { verified: true, userId: 'u1', username: 'alice' },
			requestId: 'req-0123456789',
			permission: 'settings.resolveWellIssues',
			operators: [],
			now: new Date(NOW),
			AuditLog: new FakeModel('audit_log'),
			History: new FakeModel('floor_api_history')
		});
		await h.updateById(Run, 'r1', { $set: { note: 'b' } });
		await h.updateById(Run, 'r1', { $set: { note: 'c' } }, { allowFinalized: true });
		expect(Run.updateOptions[0].allowFinalized).toBeUndefined();
		expect(Run.updateOptions[1].allowFinalized).toBe(true);
	});
});

// ── b) restoreById and restore<Noun> ────────────────────────────────────────

describe('restoreById', () => {
	function helpers() {
		const History = new FakeModel('floor_api_history');
		const Thing = new FakeModel('things', ['archivedAt', 'archivedBy']);
		const Trash = new FakeModel('robot_arm_archive_entries', ['itemId', 'restoredAt', 'restoredBy', 'purgedAt']);
		const was = { _id: 'u0', username: 'bob' };
		Thing.docs.set('t1', { _id: 't1', note: 'kept', archivedAt: new Date(NOW - 1000), archivedBy: was });
		Thing.docs.set('live', { _id: 'live', note: 'x', archivedAt: null });
		Trash.docs.set('e1', { _id: 'e1', itemId: 't1', restoredAt: null, purgedAt: null });
		Trash.docs.set('e2', { _id: 'e2', itemId: 't1', restoredAt: new Date(NOW - 500), purgedAt: null });
		Trash.docs.set('eOther', { _id: 'eOther', itemId: 'other', restoredAt: null, purgedAt: null });
		Trash.docs.set('ePurged', { _id: 'ePurged', itemId: 't1', restoredAt: null, purgedAt: new Date(NOW - 100) });
		const h = createHelpers({
			session: 's',
			device: 'imac',
			actor: { verified: true, userId: 'u1', username: 'alice' },
			requestId: 'req-0123456789',
			permission: 'settings.restoreThing',
			operators: [],
			now: new Date(NOW),
			AuditLog: new FakeModel('audit_log'),
			History
		});
		return { h, History, Thing, Trash };
	}

	it('clears archivedAt/archivedBy, keeps the prior values in history, and never deletes', async () => {
		const { h, History, Thing } = helpers();
		expect(await h.restoreById(Thing, 't1')).toEqual({ id: 't1', restored: true, entriesClosed: 0 });
		expect(Thing.docs.get('t1')).toMatchObject({ note: 'kept', archivedAt: null, archivedBy: null });
		const [row] = History.rows();
		expect(row).toMatchObject({ collection: 'things', docId: 't1', op: 'restore', after: { archivedAt: null, archivedBy: null }, actor: { userId: 'u1', username: 'alice' } });
		expect(row.before.archivedBy).toEqual({ _id: 'u0', username: 'bob' });
		expect(Thing.ops.some((o) => /delete|remove/i.test(o))).toBe(false);
		for (const f of Thing.filters) expect(Object.keys(f)).toEqual(['_id']);
	});

	it('refuses a record that is not archived (409), a missing one (404) and a filter as id (400)', async () => {
		const { h, Thing, History } = helpers();
		await expect(h.restoreById(Thing, 'live')).rejects.toMatchObject({ status: 409, message: 'Record Not Archived' });
		await expect(h.restoreById(Thing, 'nope')).rejects.toMatchObject({ status: 404 });
		await expect(h.restoreById(Thing, { $ne: null } as never)).rejects.toMatchObject({ status: 400 });
		expect(History.rows()).toHaveLength(0);
		const NoArchive = new FakeModel('plain');
		NoArchive.docs.set('p1', { _id: 'p1' });
		await expect(h.restoreById(NoArchive, 'p1')).rejects.toThrow(/archivedAt/);
	});

	it('stamps restoredAt/restoredBy on its open trash rows (with history); an already restored row is left as it is', async () => {
		const { h, Trash, History } = helpers();
		expect(await h.restoreById(helpers().Thing, 't1', { entries: { model: Trash, ids: ['e1', 'e2'] } })).toMatchObject({ entriesClosed: 1 });
		expect(Trash.docs.get('e1')).toMatchObject({ restoredBy: { _id: 'u1', username: 'alice' } });
		expect(new Date(Trash.docs.get('e1')!.restoredAt).getTime()).toBe(NOW);
		expect(new Date(Trash.docs.get('e2')!.restoredAt).getTime()).toBe(NOW - 500);
		expect(History.rows().map((r) => [r.collection, r.op])).toEqual([
			['things', 'restore'],
			['robot_arm_archive_entries', 'restore']
		]);
	});

	it("refuses another record's trash row, a purged one, a missing one, and too many, before changing anything", async () => {
		const { h, Thing, Trash, History } = helpers();
		await expect(h.restoreById(Thing, 't1', { entries: { model: Trash, ids: ['e1', 'eOther'] } })).rejects.toMatchObject({ status: 409 });
		await expect(h.restoreById(Thing, 't1', { entries: { model: Trash, ids: ['ePurged'] } })).rejects.toMatchObject({ status: 409, message: 'Archive Entry Purged' });
		await expect(h.restoreById(Thing, 't1', { entries: { model: Trash, ids: ['gone'] } })).rejects.toMatchObject({ status: 404 });
		const many = Array.from({ length: MAX_RESTORE_ENTRIES + 1 }, (_, i) => `e${i}`);
		await expect(h.restoreById(Thing, 't1', { entries: { model: Trash, ids: many } })).rejects.toMatchObject({ status: 400 });
		expect(Thing.docs.get('t1')!.archivedAt).not.toBeNull();
		expect(Trash.docs.get('e1')!.restoredAt).toBeNull();
		expect(History.rows()).toHaveLength(0);
	});

	it('no other helper may write restoredAt, restoredBy or purgedAt (the floor never purges)', async () => {
		const { h, Trash } = helpers();
		for (const f of ['restoredAt', 'restoredBy', 'purgedAt']) {
			await expect(h.updateById(Trash, 'e1', { [f]: null })).rejects.toMatchObject({ status: 400 });
			await expect(h.insertOne(Trash, { _id: `n-${f}`, itemId: 't9', [f]: null })).rejects.toMatchObject({ status: 400 });
		}
		expect(Trash.docs.get('e1')!.purgedAt).toBeNull();
	});
});

describe('restore<Noun> (recordPermissions)', () => {
	function perms(entries: boolean) {
		let Trash: FakeModel | null = null;
		let Thing: FakeModel | null = null;
		const w = world([], (m) => {
			Thing = m.Thing;
			Trash = m.Trash;
			m.Thing.docs.set('t1', { _id: 't1', status: 'superseded', archivedAt: new Date(NOW - 1000), archivedBy: { _id: 'u0', username: 'bob' } });
			m.Trash.docs.set('e1', { _id: 'e1', itemId: 't1', restoredAt: null, purgedAt: null });
		});
		const list = recordPermissions({
			group: 'settings',
			noun: 'Thing',
			model: Thing!,
			schema: { paths: {} },
			archive: { statuses: ['superseded'] },
			restore: { perMin: 30, statuses: ['active'], ...(entries ? { entries: Trash! } : {}) }
		});
		return { list, Thing: Thing!, Trash: Trash! };
	}

	it('is named restore<Noun>, target required, not queueable, audited, with a strict schema', () => {
		const { list } = perms(true);
		const p = list.find((x) => x.name === 'settings.restoreThing')!;
		expect(p).toMatchObject({ group: 'settings', target: 'required', queueable: false, audit: true, rateLimit: { perMin: 30 } });
		expect(p.schema.safeParse({ entryIds: ['e1'], status: 'active' }).success).toBe(true);
		expect(p.schema.safeParse({ status: 'superseded' }).success).toBe(false);
		expect(p.schema.safeParse({ other: 1 }).success).toBe(false);
		expect(p.schema.safeParse({ entryIds: [{ $ne: null }] }).success).toBe(false);
		expect(p.schema.safeParse({ entryIds: Array.from({ length: MAX_RESTORE_ENTRIES + 1 }, (_, i) => `e${i}`) }).success).toBe(false);
		// Without a trash model it takes no entryIds.
		expect(perms(false).list.find((x) => x.name === 'settings.restoreThing')!.schema.safeParse({ entryIds: ['e1'] }).success).toBe(false);
	});

	it('restores in place, closes the trash row and puts the status back, through the real handler', async () => {
		const { list, Thing, Trash } = perms(true);
		// The world's models are the ones the permissions were built on.
		const w2 = world(list, (m) => {
			m.Thing.docs = Thing.docs;
			m.Trash.docs = Trash.docs;
		});
		const a = await w2.send('settings.restoreThing', { entryIds: ['e1'], status: 'active' }, { target: 't1' });
		expect(a).toMatchObject({ status: 200, body: { ok: true, result: { id: 't1', restored: true, entriesClosed: 1 } } });
		expect(Thing.docs.get('t1')).toMatchObject({ status: 'active', archivedAt: null, archivedBy: null });
		expect(Trash.docs.get('e1')!.restoredBy).toEqual({ _id: 'u1', username: 'alice' });
		expect(w2.History.rows().map((r) => r.op)).toEqual(['restore', 'restore', 'update']);
		expect(w2.AuditLog.rows().map((r) => r.action)).toEqual(['floor_api.settings.restoreThing']);
		// Again: the record is live now, so a fresh request is refused and nothing changes.
		const again = await w2.send('settings.restoreThing', {}, { target: 't1' });
		expect(again).toMatchObject({ status: 409, body: { ok: false, error: 'Record Not Archived' } });
	});

	it('the Teach restore permissions are registered (pose, move set, sequence, pose camera reference)', () => {
		for (const n of ['settings.restorePose', 'settings.restoreMoveSet', 'settings.restoreSequence', 'settings.restorePoseCalibration']) {
			expect(getPermission(n), n).toMatchObject({ target: 'required', queueable: false, audit: true });
		}
		expect(getPermission('settings.restorePose')!.schema.safeParse({ entryIds: ['abc'] }).success).toBe(true);
		expect(getPermission('settings.restorePoseCalibration')!.schema.safeParse({ status: 'active' }).success).toBe(true);
		expect(getPermission('settings.restorePoseCalibration')!.schema.safeParse({ entryIds: ['abc'] }).success).toBe(false);
		// Nothing purges: no permission is named for it.
		expect(permissionNames().filter((n) => /purge/i.test(n))).toEqual([]);
	});
});

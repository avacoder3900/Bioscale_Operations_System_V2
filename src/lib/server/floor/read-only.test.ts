/**
 * Read-Only Floor (2026-12-11): the runner relay, sessions and logins through the
 * cloud, the locked-down cloud routes, and the Atlas write guard.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import mongoose from 'mongoose';

const envBox = vi.hoisted(() => ({ env: {} as Record<string, string | undefined> }));
vi.mock('$env/dynamic/private', () => envBox);

const rtBox = vi.hoisted(() => ({ rt: null as any }));
vi.mock('./runtime', () => ({ floorRuntime: () => rtBox.rt }));

const authMocks = vi.hoisted(() => ({ sessionForFloor: vi.fn(), loginForFloor: vi.fn(), logoutForFloor: vi.fn() }));
vi.mock('$lib/server/floor/cloud-auth', async (orig) => {
	const real = (await orig()) as Record<string, unknown>;
	return { ...real, ...authMocks, real };
});

import { FakeFloorDb } from './__tests__/fake-floor-db';
import { CloudClient } from './cloud';
import { CLOUD_NOT_REACHABLE, CLOUD_URL_NOT_HTTPS, RELAY_MARGIN_MS, RELAY_TIMEOUT_MS, relayTimeoutOf, relayToCloud, secureCloudUrl } from './relay';
import { SESSIONS, cloudSessionCheck, floorValidateSession, sessionIdOf, validateOnFloor, CLOUD_CHECK_MS } from './sessions';
import { LOGIN_OFFLINE, LOGIN_UNAVAILABLE, floorLogin, floorLogout, type FloorAuthCtx } from './login-relay';
import * as cloudAuthModule from '$lib/server/floor/cloud-auth';
import { AtlasWriteRefused, WRITE_LOG, WRITE_METHODS, WriteLogSink, guardModeOf, installWriteGuard, installWriteGuardFromEnv, pruneWriteLog, summarizeWrites, type WriteRecord } from './write-guard';
import { FLOOR_DB_NAME } from './config';
import * as sessionRoute from '../../../routes/api/agent/floor/session/+server';
import * as loginRoute from '../../../routes/api/agent/floor/login/+server';
import * as logoutRoute from '../../../routes/api/agent/floor/logout/+server';
import * as writesRoute from '../../../routes/api/agent/floor/writes/+server';

const real = (cloudAuthModule as unknown as { real: typeof cloudAuthModule }).real;

const AGENT = 'agent-key-0123456789-0123456789-0123456789';
const SYNC = 'floor-sync-key-0123456789';
const ON = { AGENT_API_KEY: AGENT, BIMS_ROLE: 'floor', FLOOR_MONGODB_URI: 'mongodb://127.0.0.1:27017/?replicaSet=floor', FLOOR_CLOUD_URL: 'https://cloud.test' };

function setEnv(e: Record<string, string | undefined>) {
	for (const k of Object.keys(envBox.env)) delete envBox.env[k];
	Object.assign(envBox.env, e);
}

type Call = { url: string; init: RequestInit; body: any };
function fakeFetch(answer: () => Response | Promise<Response>) {
	const calls: Call[] = [];
	const f = vi.fn(async (url: string, init: RequestInit) => {
		calls.push({ url, init, body: init.body ? JSON.parse(String(init.body)) : null });
		return answer();
	});
	return { f, calls };
}
const jsonRes = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

beforeEach(() => {
	setEnv(ON);
	for (const f of Object.values(authMocks)) f.mockReset();
});

// ── 1. the runner relay ─────────────────────────────────────────────────────

describe('Runner Relay', () => {
	it('passes the cloud status, body and content type back unchanged, with the runner key', async () => {
		const { f, calls } = fakeFetch(() => jsonRes(200, { runId: 'r1', program: { a: 1 } }));
		const res = await relayToCloud('assignment', { method: 'GET', query: { deviceId: 'ot2-b07-steprunner', waitMs: 5000 }, waitMs: 5000 }, undefined, f);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ runId: 'r1', program: { a: 1 } });
		expect(calls[0].url).toBe('https://cloud.test/api/agent/step-runner/assignment?deviceId=ot2-b07-steprunner&waitMs=5000');
		expect((calls[0].init.headers as Record<string, string>)['x-agent-api-key']).toBe(AGENT);
		expect(calls[0].init.method).toBe('GET');
	});

	it('204, refusals and retry-after pass through', async () => {
		let next: Response = new Response(null, { status: 204 });
		const { f, calls } = fakeFetch(() => next);
		expect((await relayToCloud('control', { method: 'GET', query: { deviceId: 'd', runId: 'r', after: 0, waitMs: 0 }, waitMs: 0 }, undefined, f)).status).toBe(204);
		next = jsonRes(429, { error: 'Busy' }, { 'retry-after': '7' });
		const r = await relayToCloud('events', { method: 'POST', body: { deviceId: 'd', runId: 'r', events: [{ seq: 1 }] } }, undefined, f);
		expect(r.status).toBe(429);
		expect(r.headers.get('retry-after')).toBe('7');
		expect(await r.json()).toEqual({ error: 'Busy' });
		expect(calls[1].body).toEqual({ deviceId: 'd', runId: 'r', events: [{ seq: 1 }] });
	});

	it('a cloud that does not answer is 503; a runner that hung up gets 204', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const { f } = fakeFetch(() => {
			throw new Error('ENOTFOUND');
		});
		const r = await relayToCloud('heartbeat', { method: 'POST', body: {} }, undefined, f);
		expect(r.status).toBe(503);
		expect(await r.json()).toEqual({ error: CLOUD_NOT_REACHABLE });
		const ac = new AbortController();
		ac.abort();
		expect((await relayToCloud('assignment', { method: 'GET', query: {}, waitMs: 1000 }, ac.signal, f)).status).toBe(204);
		warn.mockRestore();
	});

	it('the long-poll wait is honoured with a margin; other calls have a fixed time out', () => {
		expect(relayTimeoutOf({ method: 'GET', query: {}, waitMs: 20_000 })).toBe(20_000 + RELAY_MARGIN_MS);
		expect(relayTimeoutOf({ method: 'GET', query: {}, waitMs: 999_999 })).toBe(20_000 + RELAY_MARGIN_MS);
		expect(relayTimeoutOf({ method: 'POST', body: {} })).toBe(RELAY_TIMEOUT_MS);
	});

	it('never sends the key to a cloud that is not https', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		setEnv({ ...ON, FLOOR_CLOUD_URL: 'http://cloud.test' });
		const { f } = fakeFetch(() => jsonRes(200, {}));
		const r = await relayToCloud('heartbeat', { method: 'POST', body: {} }, undefined, f);
		expect(r.status).toBe(503);
		expect(await r.json()).toEqual({ error: CLOUD_URL_NOT_HTTPS });
		expect(f).not.toHaveBeenCalled();
		expect(secureCloudUrl('http://localhost:5176')).toBe(true);
		expect(secureCloudUrl('https://x.test')).toBe(true);
		expect(secureCloudUrl('http://10.0.0.5')).toBe(false);
		warn.mockRestore();
	});
});

// ── 2. sessions ─────────────────────────────────────────────────────────────

describe('Session Route (Cloud)', () => {
	const id = sessionIdOf('tok');
	it('answers by id, with the cloud renewal, and never a password field', async () => {
		const renewed = new Date(Date.now() + 30 * 86_400_000);
		const validate = vi.fn(async () => ({ session: { _id: id, userId: 'u1', expiresAt: renewed }, user: { _id: 'u1', username: 'alice', passwordHash: 'h', isActive: true } }));
		const r = await real.sessionForFloor(id, validate);
		expect(validate).toHaveBeenCalledWith(id);
		expect(r.session).toEqual({ id, userId: 'u1', expiresAt: renewed.toISOString() });
		expect(r.user).toEqual({ _id: 'u1', username: 'alice', isActive: true });
		expect(await real.sessionForFloor(id, async () => ({ session: null, user: null }))).toEqual({ session: null, user: null });
	});
});

describe('Sessions On The Floor', () => {
	const expires = new Date(Date.now() + 20 * 86_400_000);
	let db: FakeFloorDb;
	beforeEach(() => {
		db = new FakeFloorDb();
	});

	it('online: the cloud route is asked with the id only (never the token); the kept copy follows', async () => {
		const { f, calls } = fakeFetch(() => jsonRes(200, { session: { id: sessionIdOf('tok'), userId: 'u1', expiresAt: expires.toISOString() }, user: { _id: 'u1', username: 'alice', isActive: true } }));
		const cloud = new CloudClient({ cloudUrl: 'https://cloud.test', agentKey: AGENT, syncKey: SYNC }, f);
		const r = await validateOnFloor(db, 'tok', cloudSessionCheck(cloud), true);
		expect(r.user!.username).toBe('alice');
		expect(new Date(r.session!.expiresAt).getTime()).toBe(expires.getTime());
		expect(calls[0].url).toBe('https://cloud.test/api/agent/floor/session');
		expect(calls[0].body).toEqual({ sessionId: sessionIdOf('tok') });
		expect(JSON.stringify(calls[0])).not.toContain('"tok"');
		expect((calls[0].init.headers as Record<string, string>)['x-floor-sync-key']).toBe(SYNC);
		const kept = await db.collection(SESSIONS).findOne({ _id: sessionIdOf('tok') });
		expect(kept!.user.username).toBe('alice');
		expect(kept!.user.passwordHash).toBeUndefined();
	});

	it('offline: the kept copy is used; a cloud refusal drops it', async () => {
		let answer: () => Response = () => jsonRes(200, { session: { id: 'x', userId: 'u1', expiresAt: expires.toISOString() }, user: { _id: 'u1', username: 'alice', isActive: true } });
		const { f } = fakeFetch(() => answer());
		const cloud = new CloudClient({ cloudUrl: 'https://cloud.test', agentKey: AGENT }, f);
		await validateOnFloor(db, 'tok', cloudSessionCheck(cloud), true);
		answer = () => {
			throw new Error('ENOTFOUND');
		};
		expect((await validateOnFloor(db, 'tok', cloudSessionCheck(cloud), false)).user!.username).toBe('alice');
		expect((await validateOnFloor(db, 'tok', cloudSessionCheck(cloud), true)).user!.username).toBe('alice');
		expect(cloud.recentlyDown()).toBe(true);
		answer = () => jsonRes(200, { session: null, user: null });
		expect((await validateOnFloor(db, 'tok', cloudSessionCheck(cloud), true)).user).toBeNull();
		expect(await db.collection(SESSIONS).findOne({ _id: sessionIdOf('tok') })).toBeNull();
	});

	it('a cloud error status is not taken as a logout (the kept copy stands)', async () => {
		let status = 200;
		const { f } = fakeFetch(() => (status === 200 ? jsonRes(200, { session: { id: 'x', userId: 'u1', expiresAt: expires.toISOString() }, user: { _id: 'u1', username: 'alice', isActive: true } }) : jsonRes(status, { error: 'x' })));
		const cloud = new CloudClient({ cloudUrl: 'https://cloud.test', agentKey: AGENT }, f);
		await validateOnFloor(db, 'tok', cloudSessionCheck(cloud), true);
		status = 503;
		expect((await validateOnFloor(db, 'tok', cloudSessionCheck(cloud), true)).user!.username).toBe('alice');
	});

	it('slow: past CLOUD_CHECK_MS the kept copy is used', async () => {
		vi.useFakeTimers();
		try {
			await validateOnFloor(db, 'tok', async () => ({ session: { _id: 'x', userId: 'u1', expiresAt: expires }, user: { _id: 'u1', username: 'alice', isActive: true } }), true);
			const slow = () => new Promise<never>(() => {});
			const p = validateOnFloor(db, 'tok', slow, true);
			await vi.advanceTimersByTimeAsync(CLOUD_CHECK_MS + 10);
			expect((await p).user!.username).toBe('alice');
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('Hooks Session Check On The Floor', () => {
	const exp = new Date(Date.now() + 20 * 86_400_000).toISOString();
	afterEach(() => {
		rtBox.rt = null;
	});
	const rtWith = (answer: () => Response) => {
		const ff = fakeFetch(answer);
		const db = new FakeFloorDb();
		rtBox.rt = { cloud: new CloudClient({ cloudUrl: 'https://cloud.test', agentKey: AGENT }, ff.f), local: () => db, cfg: { cloudUrl: 'https://cloud.test' } };
		return { db, ...ff };
	};

	it('asks the cloud route only (no Session collection) and keeps the copy', async () => {
		const { db, calls } = rtWith(() => jsonRes(200, { session: { id: 'x', userId: 'u1', expiresAt: exp }, user: { _id: 'u1', username: 'alice', isActive: true } }));
		const r = await floorValidateSession('tok');
		expect(r.user!.username).toBe('alice');
		expect(r.unknown).toBeUndefined();
		expect(calls.map((c) => c.url)).toEqual(['https://cloud.test/api/agent/floor/session']);
		expect(db.collection(SESSIONS).rows()).toHaveLength(1);
	});

	it('cloud down and nothing kept: no user, and the cookie is left alone (unknown)', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		rtWith(() => {
			throw new Error('ENOTFOUND');
		});
		expect(await floorValidateSession('tok')).toEqual({ session: null, user: null, unknown: true });
		rtBox.rt = null;
		expect(await floorValidateSession('tok')).toEqual({ session: null, user: null, unknown: true });
		warn.mockRestore();
	});
});

// ── 3. login and logout ─────────────────────────────────────────────────────

describe('Login Relay (Floor)', () => {
	const ctxWith = (answer: () => Response, cloudUrl = 'https://cloud.test') => {
		const ff = fakeFetch(answer);
		const ctx: FloorAuthCtx = { cloud: new CloudClient({ cloudUrl, agentKey: AGENT, syncKey: SYNC }, ff.f), cloudUrl, db: new FakeFloorDb() };
		return { ctx, ...ff };
	};
	const exp = new Date(Date.now() + 30 * 86_400_000).toISOString();

	it('ok: the cloud makes the session; the floor gets the token and keeps a copy without password fields', async () => {
		const { ctx, calls } = ctxWith(() => jsonRes(200, { token: 'T0K', expiresAt: exp, user: { _id: 'u1', username: 'alice', isActive: true } }));
		const r = await floorLogin(ctx, 'alice', 'pw', '10.0.0.9');
		expect(r).toEqual({ ok: true, token: 'T0K', expiresAt: new Date(exp) });
		expect(calls[0].url).toBe('https://cloud.test/api/agent/floor/login');
		expect(calls[0].body).toEqual({ username: 'alice', password: 'pw', clientIp: '10.0.0.9' });
		const kept = await ctx.db!.collection(SESSIONS).findOne({ _id: sessionIdOf('T0K') });
		expect(kept!.user.username).toBe('alice');
		expect(JSON.stringify(kept)).not.toContain('pw');
	});

	it('a bad password and the rate limit come back with the cloud wording', async () => {
		let res = jsonRes(400, { error: 'Invalid username or password' });
		const { ctx } = ctxWith(() => res);
		expect(await floorLogin(ctx, 'alice', 'bad', '')).toEqual({ ok: false, status: 400, error: 'Invalid username or password' });
		res = jsonRes(429, { error: 'Too Many Login Attempts' }, { 'retry-after': '60' });
		expect(await floorLogin(ctx, 'alice', 'bad', '')).toEqual({ ok: false, status: 429, error: 'Too Many Login Attempts' });
	});

	it('offline: refused with a short message; a wrong floor key is not blamed on the password', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const { ctx } = ctxWith(() => {
			throw new Error('ENOTFOUND');
		});
		expect(await floorLogin(ctx, 'alice', 'pw', '')).toEqual({ ok: false, status: 503, error: LOGIN_OFFLINE });
		const k = ctxWith(() => jsonRes(401, { message: 'Invalid or missing floor key' }));
		expect(await floorLogin(k.ctx, 'alice', 'pw', '')).toEqual({ ok: false, status: 503, error: LOGIN_UNAVAILABLE });
		warn.mockRestore();
	});

	it('the password is never sent to a cloud that is not https', async () => {
		const { ctx, f } = ctxWith(() => jsonRes(200, {}), 'http://cloud.test');
		expect((await floorLogin(ctx, 'alice', 'pw', '')).ok).toBe(false);
		expect(f).not.toHaveBeenCalled();
	});

	it('logout: online ends the cloud session by id; offline still drops the kept copy', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const on = ctxWith(() => jsonRes(200, { ok: true }));
		await on.ctx.db!.collection(SESSIONS).insertOne({ _id: sessionIdOf('T0K'), user: { username: 'alice' } });
		await floorLogout(on.ctx, 'T0K');
		expect(on.calls[0].url).toBe('https://cloud.test/api/agent/floor/logout');
		expect(on.calls[0].body).toEqual({ sessionId: sessionIdOf('T0K') });
		expect(await on.ctx.db!.collection(SESSIONS).findOne({ _id: sessionIdOf('T0K') })).toBeNull();
		const off = ctxWith(() => {
			throw new Error('ENOTFOUND');
		});
		await off.ctx.db!.collection(SESSIONS).insertOne({ _id: sessionIdOf('T0K'), user: { username: 'alice' } });
		await floorLogout(off.ctx, 'T0K');
		expect(await off.ctx.db!.collection(SESSIONS).findOne({ _id: sessionIdOf('T0K') })).toBeNull();
		warn.mockRestore();
	});
});

describe('Login Checks (Cloud)', () => {
	const deps = (over: Partial<import('./cloud-auth').LoginDeps> = {}) => ({
		findUser: vi.fn(async (u: string) => (u === 'alice' ? { _id: 'u1', username: 'alice', passwordHash: 'HASH', isActive: true } : u === 'bob' ? { _id: 'u2', username: 'bob', passwordHash: 'HASH', isActive: false } : null)),
		compare: vi.fn(async (p: string) => p === 'right'),
		createSession: vi.fn(async () => ({ expiresAt: new Date('2027-01-10T00:00:00Z') })),
		touchLastLogin: vi.fn(),
		notifyFailed: vi.fn(),
		limited: vi.fn(async () => null as number | null),
		...over
	});

	it('the login page checks and wording, a session made in the cloud, no password back', async () => {
		const d = deps();
		const ok = await real.loginForFloor('alice', 'right', '10.0.0.9', d);
		expect(ok.ok).toBe(true);
		if (ok.ok) {
			expect(ok.token.length).toBeGreaterThan(10);
			expect(ok.expiresAt).toBe('2027-01-10T00:00:00.000Z');
			expect(JSON.stringify(ok.user)).not.toContain('HASH');
		}
		expect(d.createSession).toHaveBeenCalledWith(expect.any(String), 'u1');
		expect(d.touchLastLogin).toHaveBeenCalledWith('u1');
		expect(await real.loginForFloor('alice', 'wrong', '', d)).toEqual({ ok: false, status: 400, error: 'Invalid username or password' });
		expect(await real.loginForFloor('nobody', 'right', '', d)).toEqual({ ok: false, status: 400, error: 'Invalid username or password' });
		expect(d.notifyFailed).toHaveBeenCalledTimes(2);
		expect(await real.loginForFloor('bob', 'right', '', d)).toEqual({ ok: false, status: 403, error: 'Account is deactivated. Contact an administrator.' });
		expect(await real.loginForFloor('', 'x', '', d)).toMatchObject({ status: 400 });
	});

	it('rate limited before the password is checked', async () => {
		const d = deps({ limited: vi.fn(async () => 120) });
		expect(await real.loginForFloor('alice', 'right', '', d)).toEqual({ ok: false, status: 429, error: real.TOO_MANY, retryAfter: 120 });
		expect(d.compare).not.toHaveBeenCalled();
		expect(d.createSession).not.toHaveBeenCalled();
	});

	it('the limiter counts per username, client and floor, and fails open', async () => {
		const counts = new Map<string, number>();
		const counter = async (k: string) => {
			counts.set(k, (counts.get(k) ?? 0) + 1);
			return counts.get(k)!;
		};
		const now = Date.UTC(2026, 11, 11, 10, 0, 0);
		for (let i = 0; i < real.LOGIN_LIMITS.perUsername; i++) expect(await real.loginLimited('Alice', `c${i}`, { now, counter })).toBeNull();
		expect(await real.loginLimited('alice', 'cX', { now, counter })).toBeGreaterThan(0);
		const err = vi.spyOn(console, 'error').mockImplementation(() => {});
		expect(
			await real.loginLimited('alice', 'c', {
				now,
				counter: async () => {
					throw new Error('down');
				}
			})
		).toBeNull();
		err.mockRestore();
	});
});

// ── the cloud routes are locked down ─────────────────────────────────────────

describe('Floor Auth Routes Locked Down', () => {
	type H = (ev: any) => Promise<Response>;
	const call = async (h: unknown, req: Request) => {
		try {
			return await (h as H)({ request: req, url: new URL(req.url) });
		} catch (e) {
			return new Response(null, { status: (e as { status?: number }).status ?? 500 });
		}
	};
	const post = (path: string, body: unknown, headers: Record<string, string>) =>
		new Request(`https://bims.test/api/agent/floor/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
	const id = sessionIdOf('tok');

	beforeEach(() => {
		setEnv({ AGENT_API_KEY: AGENT, FLOOR_SYNC_KEY: SYNC, VERCEL: '1' });
		authMocks.sessionForFloor.mockResolvedValue({ session: null, user: null });
		authMocks.loginForFloor.mockResolvedValue({ ok: false, status: 400, error: 'Invalid username or password' });
		authMocks.logoutForFloor.mockResolvedValue(undefined);
	});

	it('each route exports POST only', () => {
		for (const m of [sessionRoute, loginRoute, logoutRoute]) expect(Object.keys(m)).toEqual(['POST']);
		expect(Object.keys(writesRoute)).toEqual(['GET']);
	});

	it('the floor key only: no key, or the general agent key while FLOOR_SYNC_KEY is set, is 401', async () => {
		for (const [route, path, body] of [
			[sessionRoute, 'session', { sessionId: id }],
			[loginRoute, 'login', { username: 'a', password: 'b' }],
			[logoutRoute, 'logout', { sessionId: id }]
		] as const) {
			expect((await call(route.POST, post(path, body, {}))).status).toBe(401);
			expect((await call(route.POST, post(path, body, { 'x-agent-api-key': AGENT }))).status).toBe(401);
			expect((await call(route.POST, post(path, body, { 'x-floor-sync-key': 'wrong-key-of-same-len-xx' }))).status).toBe(401);
			expect((await call(route.POST, post(path, body, { 'x-floor-sync-key': SYNC }))).status).toBeLessThan(500);
		}
		expect(authMocks.sessionForFloor).toHaveBeenCalledOnce();
		expect(authMocks.loginForFloor).toHaveBeenCalledOnce();
		expect(authMocks.logoutForFloor).toHaveBeenCalledOnce();
	});

	it('bad ids and big bodies are refused before any database work', async () => {
		const k = { 'x-floor-sync-key': SYNC };
		expect((await call(sessionRoute.POST, post('session', { sessionId: 'tok' }, k))).status).toBe(400);
		expect((await call(logoutRoute.POST, post('logout', { sessionId: id.toUpperCase() }, k))).status).toBe(400);
		expect((await call(loginRoute.POST, post('login', JSON.stringify({ username: 'a', password: 'x'.repeat(5000) }), k))).status).toBe(400);
		expect((await call(loginRoute.POST, post('login', 'not json', k))).status).toBe(400);
		expect(authMocks.sessionForFloor).not.toHaveBeenCalled();
		expect(authMocks.loginForFloor).not.toHaveBeenCalled();
		expect(authMocks.logoutForFloor).not.toHaveBeenCalled();
	});

	it('login answers carry the status, the retry time and never the password', async () => {
		authMocks.loginForFloor.mockResolvedValue({ ok: false, status: 429, error: 'Too Many Login Attempts', retryAfter: 60 });
		const r = await call(loginRoute.POST, post('login', { username: 'a', password: 'secret-pw' }, { 'x-floor-sync-key': SYNC }));
		expect(r.status).toBe(429);
		expect(r.headers.get('retry-after')).toBe('60');
		expect(await r.text()).not.toContain('secret-pw');
		authMocks.loginForFloor.mockResolvedValue({ ok: true, token: 'T', expiresAt: '2027-01-01T00:00:00.000Z', user: { _id: 'u1' } });
		const ok = await call(loginRoute.POST, post('login', { username: 'a', password: 'secret-pw' }, { 'x-floor-sync-key': SYNC }));
		expect(await ok.json()).toEqual({ token: 'T', expiresAt: '2027-01-01T00:00:00.000Z', user: { _id: 'u1' } });
	});

	it('without FLOOR_SYNC_KEY floor sync is refused: the agent key is not a floor key (PRD 01 R14)', async () => {
		setEnv({ AGENT_API_KEY: AGENT });
		expect((await call(sessionRoute.POST, post('session', { sessionId: id }, { 'x-floor-sync-key': AGENT }))).status).toBe(401);
		expect((await call(sessionRoute.POST, post('session', { sessionId: id }, { 'x-agent-api-key': AGENT }))).status).toBe(401);
	});

	it('the writes route is off away from the floor', async () => {
		const r = await call(writesRoute.GET, new Request('https://bims.test/api/agent/floor/writes', { headers: { 'x-agent-api-key': AGENT } }));
		expect(await r.json()).toEqual({ enabled: false, mode: null });
		expect((await call(writesRoute.GET, new Request('https://bims.test/api/agent/floor/writes'))).status).toBe(401);
	});
});

// ── 4. the Atlas write guard ────────────────────────────────────────────────

describe('Atlas Write Guard', () => {
	class FakeColl {
		calls: string[] = [];
		constructor(
			public dbName: string,
			public collectionName: string
		) {}
	}
	const proto = FakeColl.prototype as any;
	for (const m of [...WRITE_METHODS, 'aggregate', 'findOne']) {
		proto[m] = function (this: FakeColl) {
			this.calls.push(m);
			return Promise.resolve('done');
		};
	}
	let uninstall: (() => void) | null = null;
	afterEach(() => {
		uninstall?.();
		uninstall = null;
	});

	it('is only on for the floor and only for log or refuse', () => {
		expect(guardModeOf({ ...ON, FLOOR_ATLAS_WRITES: 'log' })).toBe('log');
		expect(guardModeOf({ ...ON, FLOOR_ATLAS_WRITES: 'Refuse' })).toBe('refuse');
		expect(guardModeOf(ON)).toBeNull();
		expect(guardModeOf({ ...ON, FLOOR_ATLAS_WRITES: 'yes' })).toBeNull();
		expect(guardModeOf({ ...ON, FLOOR_ATLAS_WRITES: 'refuse', VERCEL: '1' })).toBeNull();
		expect(guardModeOf({ AGENT_API_KEY: AGENT, FLOOR_ATLAS_WRITES: 'refuse' })).toBeNull();
	});

	it('off on Vercel: nothing is installed on the driver', async () => {
		const before = (mongoose.mongo.Collection.prototype as any).insertOne;
		expect(await installWriteGuardFromEnv({ ...ON, FLOOR_ATLAS_WRITES: 'refuse', VERCEL: '1' })).toBeNull();
		expect((mongoose.mongo.Collection.prototype as any).insertOne).toBe(before);
	});

	it('covers every write method the driver has', () => {
		const real = mongoose.mongo.Collection.prototype as any;
		for (const m of ['insertOne', 'insertMany', 'updateOne', 'updateMany', 'replaceOne', 'deleteOne', 'deleteMany', 'findOneAndUpdate', 'findOneAndReplace', 'findOneAndDelete', 'bulkWrite']) {
			expect(typeof real[m]).toBe('function');
			expect(WRITE_METHODS).toContain(m);
		}
	});

	it('log: records the write with its source and lets it through; reads are not touched', async () => {
		const recs: WriteRecord[] = [];
		uninstall = installWriteGuard('log', { record: (r) => recs.push(r), source: () => '/robot-arm/run' }, proto);
		const c = new FakeColl('bims', 'step_program_runs');
		expect(await (c as any).updateOne({}, {})).toBe('done');
		expect(await (c as any).findOne({})).toBe('done');
		expect(c.calls).toEqual(['updateOne', 'findOne']);
		expect(recs).toHaveLength(1);
		expect(recs[0]).toMatchObject({ db: 'bims', collection: 'step_program_runs', op: 'updateOne', source: '/robot-arm/run', refused: false });
	});

	it('refuse: a clear error and the write never happens', async () => {
		const recs: WriteRecord[] = [];
		uninstall = installWriteGuard('refuse', { record: (r) => recs.push(r), source: () => null }, proto);
		const c = new FakeColl('bims', 'sessions');
		await expect((c as any).deleteOne({})).rejects.toBeInstanceOf(AtlasWriteRefused);
		await expect((c as any).bulkWrite([])).rejects.toThrow('Atlas Write Refused On The Floor: sessions.bulkWrite');
		expect(() => (c as any).aggregate([{ $match: {} }, { $out: 'x' }])).toThrow(AtlasWriteRefused);
		expect(await (c as any).aggregate([{ $match: {} }])).toBe('done');
		expect(c.calls).toEqual(['aggregate']);
		expect(recs.every((r) => r.refused)).toBe(true);
		expect(recs[0].source).not.toBe('');
	});

	it('the floor local database is never touched', async () => {
		const recs: WriteRecord[] = [];
		uninstall = installWriteGuard('refuse', { record: (r) => recs.push(r), source: () => null }, proto);
		const c = new FakeColl(FLOOR_DB_NAME, 'floor_outbox');
		expect(await (c as any).insertOne({})).toBe('done');
		expect(recs).toHaveLength(0);
	});

	it('uninstall puts the driver back', () => {
		const before = proto.insertOne;
		installWriteGuard('log', { record: () => {}, source: () => null }, proto)();
		expect(proto.insertOne).toBe(before);
	});

	it('the log goes to the local floor_write_log, is summarised and pruned after 14 days', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const db = new FakeFloorDb();
		const sink = new WriteLogSink(() => db);
		const now = Date.now();
		const rec = (collection: string, op: string, ago = 0): WriteRecord => ({ db: 'bims', collection, op, source: '/x', at: new Date(now - ago), refused: false });
		sink.record(rec('audit_logs', 'insertOne'));
		sink.record(rec('audit_logs', 'insertOne'));
		sink.record(rec('robot_arm_moves', 'insertMany'));
		await sink.flush();
		await new Promise((r) => setTimeout(r, 0));
		expect(db.collection(WRITE_LOG).rows()).toHaveLength(3);
		await db.collection(WRITE_LOG).insertOne({ _id: 'old', ...rec('users', 'updateOne', 15 * 86_400_000) });
		const s = await summarizeWrites(db, 24, new Date(now + 1));
		expect(s.total).toBe(3);
		expect(s.rows[0]).toMatchObject({ collection: 'audit_logs', op: 'insertOne', source: '/x', count: 2 });
		await pruneWriteLog(db, new Date(now));
		expect(await db.collection(WRITE_LOG).findOne({ _id: 'old' })).toBeNull();
		expect(db.collection(WRITE_LOG).rows()).toHaveLength(3);
		warn.mockRestore();
	});

	it('with the local database down, records wait in memory and never block', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		let up: FakeFloorDb | null = null;
		const sink = new WriteLogSink(() => up);
		sink.record({ db: 'bims', collection: 'a', op: 'insertOne', source: '/x', at: new Date(), refused: false });
		expect(sink.pending).toBe(1);
		up = new FakeFloorDb();
		await sink.flush();
		expect(sink.pending).toBe(0);
		expect(up.collection(WRITE_LOG).rows()).toHaveLength(1);
		warn.mockRestore();
	});
});

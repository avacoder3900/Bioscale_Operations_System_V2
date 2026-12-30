import { beforeEach, describe, expect, it, vi } from 'vitest';

// Hub PRD 19 A1 + A3. The real push code runs; the database is an in-memory stand-in and web-push is mocked.
const state = vi.hoisted(() => ({
	subs: [] as any[],
	audits: [] as any[],
	hub: null as any,
	env: {} as Record<string, string | undefined>,
	sends: [] as { endpoint: string; payload: any; options: any }[],
	fail: {} as Record<string, number>, // endpoint → status code to fail with (0 = network error)
	n: 0
}));

vi.mock('$env/dynamic/private', () => ({ env: state.env }));
vi.mock('web-push', () => ({
	default: {
		sendNotification: vi.fn(async (sub: any, payload: string, options: any) => {
			state.sends.push({ endpoint: sub.endpoint, payload: JSON.parse(payload), options });
			if (sub.endpoint in state.fail) throw Object.assign(new Error('push failed'), { statusCode: state.fail[sub.endpoint] });
			return { statusCode: 201 };
		})
	}
}));
const match = (doc: any, q: any) =>
	Object.entries(q).every(([k, v]: [string, any]) => (v && typeof v === 'object' && '$in' in v ? v.$in.includes(doc[k]) : doc[k] === v));
const lean = (value: any) => {
	const api: any = { select: () => api, lean: async () => structuredClone(value) };
	return api;
};
vi.mock('$lib/server/db', () => ({
	connectDB: async () => {},
	generateId: () => `id${++state.n}`,
	AuditLog: { create: async (row: any) => state.audits.push(row) },
	HubSetting: { findById: () => lean(state.hub) },
	PushSubscription: {
		find: (q: any) => lean(state.subs.filter((s) => match(s, q))),
		findOne: (q: any) => lean(state.subs.find((s) => match(s, q)) ?? null),
		countDocuments: async (q: any) => state.subs.filter((s) => match(s, q)).length,
		create: async (doc: any) => void state.subs.push(structuredClone(doc)),
		updateOne: async (q: any, u: any) => {
			const s = state.subs.find((x) => match(x, q));
			if (!s) return;
			Object.assign(s, u.$set ?? {});
			for (const [k, v] of Object.entries(u.$inc ?? {})) s[k] = (s[k] ?? 0) + (v as number);
		},
		deleteOne: async (q: any) => {
			const i = state.subs.findIndex((x) => match(x, q));
			if (i >= 0) state.subs.splice(i, 1);
		}
	}
}));

import { BODY_MAX, TITLE_MAX, buildPayload, cleanKindsOff, cleanText, isAllowedPushEndpoint, makeRateLimiter, parseSubscription, safeAppPath } from './logic';
import { readPushKeys } from './config';
import { notify, notifyAssigned, notifyMany, notifyNewTasks, notifyReviewReady, notifySessionEvent, pushState } from './notify';
import { PushError, removeSubscription, saveSubscription, setKindsOff } from './subscriptions';
import { SERVICE_WORKER_SOURCE } from './sw-source';
import { GET as getConfig } from '../../../routes/api/app/push/config/+server';
import { POST as postSubscribe, DELETE as deleteSubscribe, PATCH as patchSubscribe } from '../../../routes/api/app/push/subscribe/+server';
import { POST as postTest } from '../../../routes/api/app/push/test/+server';

// Made-up values of the right length. Not keys to anything.
const FAKE_PUBLIC = 'B' + 'A'.repeat(86);
const FAKE_PRIVATE = 'Z'.repeat(43);
const P256DH = 'B' + 'C'.repeat(86);
const AUTH = 'D'.repeat(22);
const FCM = 'https://fcm.googleapis.com/fcm/send/device-one';
const APPLE = 'https://web.push.apple.com/device-two';
const browserSub = (endpoint = FCM) => ({ endpoint, expirationTime: null, keys: { p256dh: P256DH, auth: AUTH } });
const row = (over: any = {}) => ({ _id: `s${++state.n}`, userId: 'u1', endpoint: FCM, keys: { p256dh: P256DH, auth: AUTH }, deviceLabel: 'Android', userAgent: '', kindsOff: [], createdAt: new Date(), lastOkAt: null, failCount: 0, ...over });
const jacob = { _id: 'u1', username: 'jacob' };
const ale = { _id: 'u2', username: 'alejandro' };
const keysOn = () => Object.assign(state.env, { VAPID_PUBLIC_KEY: FAKE_PUBLIC, VAPID_PRIVATE_KEY: FAKE_PRIVATE, VAPID_SUBJECT: 'mailto:ops@example.com' });

beforeEach(() => {
	state.subs = [];
	state.audits = [];
	state.hub = null;
	state.sends = [];
	state.fail = {};
	for (const k of Object.keys(state.env)) delete state.env[k];
	for (const k of ['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_SUBJECT']) delete process.env[k];
	vi.restoreAllMocks();
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('endpoint host allow-list (R10)', () => {
	it.each([
		FCM,
		APPLE,
		'https://api.push.apple.com/abc',
		'https://updates.push.services.mozilla.com/wpush/v2/abc',
		'https://wns2-by3p.notify.windows.com/w/?token=abc'
	])('accepts %s', (url) => expect(isAllowedPushEndpoint(url)).toBe(true));

	it.each([
		'http://fcm.googleapis.com/fcm/send/x',
		'https://fcm.googleapis.com.evil.example/fcm/send/x',
		'https://evil.example/fcm.googleapis.com',
		'https://push.apple.com.evil.example/x',
		'https://.push.apple.com/x',
		'https://user:pw@fcm.googleapis.com/x',
		'https://fcm.googleapis.com:8443/x',
		'https://localhost/x',
		'https://169.254.169.254/latest/meta-data',
		'https://bioscale-operations-system-mongodb.vercel.app/api/x',
		'javascript:alert(1)',
		'',
		null,
		42,
		'https://fcm.googleapis.com/' + 'x'.repeat(2000)
	])('refuses %s', (url) => expect(isAllowedPushEndpoint(url)).toBe(false));

	it('parseSubscription needs a known host and well-formed keys', () => {
		expect(parseSubscription(browserSub())).toEqual({ endpoint: FCM, keys: { p256dh: P256DH, auth: AUTH } });
		expect(parseSubscription(browserSub('https://evil.example/x'))).toBeNull();
		expect(parseSubscription({ endpoint: FCM })).toBeNull();
		expect(parseSubscription({ endpoint: FCM, keys: { p256dh: 'short', auth: AUTH } })).toBeNull();
		expect(parseSubscription({ endpoint: FCM, keys: { p256dh: P256DH, auth: 'has spaces and $' } })).toBeNull();
		expect(parseSubscription('nope')).toBeNull();
	});
});

describe('text limits (R14, D3)', () => {
	it('cuts the title to 60 and the body to 120 characters and strips control characters', () => {
		const p = buildPayload({ kind: 'assigned', title: 'T'.repeat(200), body: 'line one\nline\ttwo\u0000\u001b[31m ' + 'b'.repeat(300), url: '/app/tasks', tag: 'task-1' });
		expect([...p.title].length).toBe(TITLE_MAX);
		expect([...p.body].length).toBe(BODY_MAX);
		// eslint-disable-next-line no-control-regex
		expect(p.body).not.toMatch(/[\u0000-\u001f\u007f]/);
		expect(p.body.startsWith('line one line two [31m b')).toBe(true);
	});
	it('leaves short text alone and collapses spaces', () => {
		expect(cleanText('  TASK-12   Fix  the  pump ', 120)).toBe('TASK-12 Fix the pump');
	});
	it('only same-site paths survive as the url', () => {
		expect(safeAppPath('/app/tasks')).toBe('/app/tasks');
		for (const bad of ['https://evil.example', '//evil.example', '/\\evil.example', 'app/tasks', '', null, 'javascript:alert(1)']) expect(safeAppPath(bad)).toBe('/app');
		expect(buildPayload({ kind: 'test', title: 'x', url: '//evil.example' }).url).toBe('/app');
	});
	it('the tag holds only safe characters', () => {
		expect(buildPayload({ kind: 'test', title: 'x', tag: 'task-<1>"' }).tag).toBe('task-1');
		expect(buildPayload({ kind: 'test', title: 'x' }).tag).toBe('test');
	});
});

describe('no keys (R2)', () => {
	it('readPushKeys wants all three, well formed', () => {
		const all = { VAPID_PUBLIC_KEY: FAKE_PUBLIC, VAPID_PRIVATE_KEY: FAKE_PRIVATE, VAPID_SUBJECT: 'mailto:ops@example.com' };
		expect(readPushKeys(all)).not.toBeNull();
		for (const k of Object.keys(all)) expect(readPushKeys({ ...all, [k]: '' })).toBeNull();
		expect(readPushKeys({ ...all, VAPID_SUBJECT: 'ops@example.com' })).toBeNull();
		expect(readPushKeys({ ...all, VAPID_PUBLIC_KEY: 'too-short' })).toBeNull();
	});
	it('notify does nothing and does not throw', async () => {
		state.subs.push(row());
		await expect(notify('u1', { kind: 'test', title: 'Test Notification' })).resolves.toEqual({ sent: 0, removed: 0, skipped: 0 });
		expect(state.sends).toHaveLength(0);
		expect(await pushState()).toEqual({ configured: false, enabled: false, publicKey: null });
	});
	it('the config endpoint reports off with no key, and the test endpoint answers 503', async () => {
		const res = await getConfig({ locals: { user: jacob } } as any);
		expect(await res.json()).toEqual({ enabled: false, publicKey: null });
		const t = await postTest({ locals: { user: { _id: 'u-nokeys', username: 'x' } } } as any);
		expect(t.status).toBe(503);
	});
});

describe('sending', () => {
	beforeEach(keysOn);

	it('sends the cleaned payload to every device of the person, signed with the keys', async () => {
		state.subs.push(row(), row({ endpoint: APPLE }), row({ userId: 'u2', endpoint: FCM + '-other' }));
		const out = await notify('u1', { kind: 'assigned', title: 'On Your List', body: 'TASK-123 Fix the pump', url: '/app/tasks', tag: 'task-9' });
		expect(out).toEqual({ sent: 2, removed: 0, skipped: 0 });
		expect(state.sends.map((s) => s.endpoint).sort()).toEqual([FCM, APPLE].sort());
		expect(state.sends[0].payload).toEqual({ title: 'On Your List', body: 'TASK-123 Fix the pump', tag: 'task-9', url: '/app/tasks' });
		expect(state.sends[0].options.vapidDetails.subject).toBe('mailto:ops@example.com');
		expect(state.subs[0].lastOkAt).toBeInstanceOf(Date);
	});

	it('removes a subscription on 404 and on 410 (R5)', async () => {
		state.subs.push(row(), row({ endpoint: APPLE }), row({ endpoint: FCM + '-ok' }));
		state.fail = { [FCM]: 404, [APPLE]: 410 };
		expect(await notify('u1', { kind: 'test', title: 'Test Notification' })).toEqual({ sent: 1, removed: 2, skipped: 0 });
		expect(state.subs.map((s) => s.endpoint)).toEqual([FCM + '-ok']);
	});

	it('counts other failures and removes on the fifth in a row; a success resets the count', async () => {
		state.subs.push(row());
		state.fail = { [FCM]: 500 };
		for (let i = 1; i <= 4; i++) {
			expect(await notify('u1', { kind: 'test', title: 'x' })).toEqual({ sent: 0, removed: 0, skipped: 0 });
			expect(state.subs[0].failCount).toBe(i);
		}
		state.fail = {};
		await notify('u1', { kind: 'test', title: 'x' });
		expect(state.subs[0].failCount).toBe(0);
		state.fail = { [FCM]: 0 };
		for (let i = 0; i < 4; i++) await notify('u1', { kind: 'test', title: 'x' });
		expect(state.subs).toHaveLength(1);
		expect(await notify('u1', { kind: 'test', title: 'x' })).toEqual({ sent: 0, removed: 1, skipped: 0 });
		expect(state.subs).toHaveLength(0);
	});

	it('skips a device that switched the kind off (D4)', async () => {
		state.subs.push(row({ kindsOff: ['assigned'] }), row({ endpoint: APPLE }));
		expect(await notify('u1', { kind: 'assigned', title: 'On Your List' })).toEqual({ sent: 1, removed: 0, skipped: 1 });
		expect(state.sends.map((s) => s.endpoint)).toEqual([APPLE]);
	});

	it('the kill switch stops everything; a missing setting means on (R17)', async () => {
		state.subs.push(row());
		state.hub = { _id: 'hub', pushEnabled: false };
		expect(await notify('u1', { kind: 'test', title: 'x' })).toEqual({ sent: 0, removed: 0, skipped: 0 });
		expect(state.sends).toHaveLength(0);
		expect((await pushState()).enabled).toBe(false);
		expect(await (await getConfig({ locals: { user: jacob } } as any)).json()).toEqual({ enabled: false, publicKey: null });
		state.hub = { _id: 'hub' };
		expect((await notify('u1', { kind: 'test', title: 'x' })).sent).toBe(1);
	});

	it('never throws, whatever it is handed', async () => {
		await expect(notify(undefined as any, undefined as any)).resolves.toEqual({ sent: 0, removed: 0, skipped: 0 });
		await expect(notifyMany(['u1'], { kind: 'nope' as any, title: 'x' })).resolves.toEqual({ sent: 0, removed: 0, skipped: 0 });
		await expect(notifyMany(null as any, { kind: 'test', title: 'x' })).resolves.toEqual({ sent: 0, removed: 0, skipped: 0 });
	});

	it('notifyMany sends once per person, duplicates folded', async () => {
		state.subs.push(row(), row({ userId: 'u2', endpoint: APPLE }));
		expect((await notifyMany(['u1', 'u2', 'u1'], { kind: 'test', title: 'x' })).sent).toBe(2);
	});

	it('the private key is in no response and no log line', async () => {
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		state.subs.push(row());
		state.fail = { [FCM]: 500 };
		await notify('u1', { kind: 'test', title: 'x' });
		const config = await (await getConfig({ locals: { user: jacob } } as any)).text();
		expect(JSON.parse(config)).toEqual({ enabled: true, publicKey: FAKE_PUBLIC });
		const printed = JSON.stringify([...log.mock.calls, ...warn.mock.calls]);
		expect(config + printed).not.toContain(FAKE_PRIVATE);
		expect(printed).not.toContain(FCM);
	});
});

describe('the kinds (R15)', () => {
	beforeEach(() => {
		keysOn();
		state.subs.push(row({ userId: 'u1' }), row({ userId: 'u2', endpoint: APPLE }));
	});

	it('assigned: to the new owner, never to the actor', async () => {
		await notifyAssigned('u2', [{ id: 't1', trackingNumber: 'TASK-123', title: 'Fix the pump' }], 'u1');
		expect(state.sends).toHaveLength(1);
		expect(state.sends[0].endpoint).toBe(APPLE);
		expect(state.sends[0].payload).toEqual({ title: 'On Your List', body: 'TASK-123 Fix the pump', tag: 'task-t1', url: '/app/tasks' });
		await notifyAssigned('u1', [{ id: 't1', title: 'Mine' }], 'u1');
		await notifyAssigned('u2', [], 'u1');
		expect(state.sends).toHaveLength(1);
	});
	it('assigned: several items in one give make one notification', async () => {
		await notifyAssigned('u2', [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }, { id: 'c', title: 'C' }], 'u1');
		expect(state.sends).toHaveLength(1);
		expect(state.sends[0].payload.body).toBe('3 Items');
	});
	it('session ended and stuck go to the requester; the stuck reason is a fixed label', async () => {
		const session = { _id: 'ses1', trackingNumber: 'TASK-77', taskTitle: 'Rework the lid', requestedBy: { _id: 'u1', username: 'jacob' }, lastNote: 'SECRET transcript text', error: 'stack trace' };
		await notifySessionEvent(session, { type: 'ended' });
		await notifySessionEvent(session, { type: 'stuck', reason: 'trust_prompt' });
		await notifySessionEvent(session, { type: 'stuck', reason: 'anything else' as any });
		expect(state.sends.map((s) => s.payload)).toEqual([
			{ title: 'Session Finished', body: 'TASK-77 Rework the lid', tag: 'session-ses1', url: '/app/agents' },
			{ title: 'Session Needs You', body: 'TASK-77 Trust Prompt', tag: 'session-ses1', url: '/app/agents' },
			{ title: 'Session Needs You', body: 'TASK-77 Needs A Person', tag: 'session-ses1', url: '/app/agents' }
		]);
		expect(JSON.stringify(state.sends)).not.toContain('SECRET');
		expect(await notifySessionEvent({ requestedBy: null }, { type: 'ended' })).toEqual({ sent: 0, removed: 0, skipped: 0 });
	});
	it('review ready goes to the review item owner, else the reviewer, with the title only', async () => {
		await notifyReviewReady({ id: 'r1', title: 'Review: TASK-77 Rework the lid', description: 'PRIVATE', assignee: { _id: 'u2' } } as any);
		await notifyReviewReady({ id: 'r2', title: 'Morning Review', reviewerId: 'u1' });
		expect(state.sends.map((s) => [s.endpoint, s.payload.title, s.payload.body])).toEqual([
			[APPLE, 'Review Ready', 'Review: TASK-77 Rework the lid'],
			[FCM, 'Review Ready', 'Morning Review']
		]);
		expect(JSON.stringify(state.sends)).not.toContain('PRIVATE');
	});
	it('review ready for the morning draft opens the phone app\u2019s Review screen (hub PRD 30 R16)', async () => {
		await notifyReviewReady({ id: 'r3', title: 'Review the morning draft for 2026-12-29', assignee: { _id: 'u1' } } as any, '/app/review?day=2026-12-29');
		expect(state.sends[0].payload).toMatchObject({ title: 'Review Ready', url: '/app/review?day=2026-12-29' });
	});
	it('new tasks from the morning review: one notification a person, numbers only (hub PRD 30 R12)', async () => {
		await notifyNewTasks('u2', [{ id: 'a', trackingNumber: 'TASK-1', title: 'SECRET A' }, { id: 'b', trackingNumber: 'TASK-2', title: 'B' }, { id: 'c', trackingNumber: 'TASK-3', title: 'C' }], 'u1');
		expect(state.sends).toHaveLength(1);
		expect(state.sends[0].payload).toEqual({ title: '3 New Tasks On Your List', body: 'TASK-1, TASK-2, TASK-3', tag: 'morning-review', url: '/app/tasks' });
		await notifyNewTasks('u2', [{ id: 'a', trackingNumber: 'TASK-1', title: 'Fix the pump' }], 'u1');
		expect(state.sends[1].payload).toMatchObject({ title: '1 New Task On Your List', body: 'TASK-1 Fix the pump' });
		await notifyNewTasks('u1', [{ id: 'a', title: 'Mine' }], 'u1');
		await notifyNewTasks('u2', [], 'u1');
		expect(state.sends).toHaveLength(2);
	});
});

describe('subscribe, unsubscribe and ownership (R10–R12)', () => {
	it('saves a device for the signed-in person and refuses unknown hosts', async () => {
		expect(await saveSubscription(jacob, { subscription: browserSub(), deviceLabel: 'Android', userAgent: 'x'.repeat(900) })).toEqual({ deviceLabel: 'Android', kindsOff: [] });
		expect(state.subs).toHaveLength(1);
		expect(state.subs[0]).toMatchObject({ userId: 'u1', endpoint: FCM, failCount: 0 });
		expect(state.subs[0].userAgent.length).toBeLessThanOrEqual(300);
		await expect(saveSubscription(jacob, { subscription: browserSub('https://evil.example/x') })).rejects.toBeInstanceOf(PushError);
		expect(state.subs).toHaveLength(1);
		expect(JSON.stringify(state.audits)).not.toContain(FCM);
	});
	it('saving again keeps the switches; one row per endpoint', async () => {
		await saveSubscription(jacob, { subscription: browserSub(), deviceLabel: 'Android' });
		await setKindsOff(jacob, FCM, ['assigned', 'test', 'made_up']);
		expect(await saveSubscription(jacob, { subscription: browserSub(), deviceLabel: 'Android' })).toEqual({ deviceLabel: 'Android', kindsOff: ['assigned'] });
		expect(state.subs).toHaveLength(1);
	});
	it('a device follows whoever is signed in on it now', async () => {
		await saveSubscription(jacob, { subscription: browserSub(), deviceLabel: 'Android' });
		await setKindsOff(jacob, FCM, ['assigned']);
		await saveSubscription(ale, { subscription: browserSub(), deviceLabel: 'Android' });
		expect(state.subs).toHaveLength(1);
		expect(state.subs[0]).toMatchObject({ userId: 'u2', kindsOff: [] });
	});
	it('nobody can remove or change another person\'s device', async () => {
		await saveSubscription(jacob, { subscription: browserSub(), deviceLabel: 'Android' });
		expect(await removeSubscription(ale, FCM)).toEqual({ removed: false });
		await expect(setKindsOff(ale, FCM, ['assigned'])).rejects.toMatchObject({ status: 404 });
		expect(state.subs).toHaveLength(1);
		expect(state.subs[0].kindsOff).toEqual([]);
		expect(await removeSubscription(jacob, FCM)).toEqual({ removed: true });
		expect(state.subs).toHaveLength(0);
	});
	it('ten devices a person at most', async () => {
		for (let i = 0; i < 10; i++) await saveSubscription(jacob, { subscription: browserSub(`${FCM}-${i}`) });
		await expect(saveSubscription(jacob, { subscription: browserSub(`${FCM}-10`) })).rejects.toMatchObject({ status: 409 });
	});
	it('cleanKindsOff keeps only kinds a person may switch off', () => {
		expect(cleanKindsOff(['review_ready', 'assigned', 'assigned', 'test', 7])).toEqual(['assigned', 'review_ready']);
		expect(cleanKindsOff('assigned')).toEqual([]);
	});
});

describe('endpoints (R9–R13)', () => {
	const req = (body: unknown) => new Request('http://localhost/api/app/push/subscribe', { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'UnitTest' }, body: typeof body === 'string' ? body : JSON.stringify(body) });

	it('every route answers 401 without a cookie session', async () => {
		const locals = { user: null };
		for (const res of [
			await getConfig({ locals } as any),
			await postSubscribe({ locals, request: req({}) } as any),
			await patchSubscribe({ locals, request: req({}) } as any),
			await deleteSubscribe({ locals, request: req({}) } as any),
			await postTest({ locals } as any)
		]) expect(res.status).toBe(401);
	});
	it('subscribe, switch a kind off, unsubscribe', async () => {
		const locals = { user: jacob };
		const a = await postSubscribe({ locals, request: req({ subscription: browserSub(), deviceLabel: 'Android' }) } as any);
		expect(a.status).toBe(200);
		expect(state.subs[0]).toMatchObject({ userId: 'u1', userAgent: 'UnitTest' });
		const b = await patchSubscribe({ locals, request: req({ endpoint: FCM, kindsOff: ['session_ended'] }) } as any);
		expect(await b.json()).toEqual({ device: { deviceLabel: 'Android', kindsOff: ['session_ended'] } });
		const other = await deleteSubscribe({ locals: { user: ale }, request: req({ endpoint: FCM }) } as any);
		expect(await other.json()).toEqual({ removed: false });
		const c = await deleteSubscribe({ locals, request: req({ endpoint: FCM }) } as any);
		expect(await c.json()).toEqual({ removed: true });
	});
	it('bad input is a 400, an oversized body a 413', async () => {
		const locals = { user: jacob };
		expect((await postSubscribe({ locals, request: req({ subscription: browserSub('https://evil.example/x') }) } as any)).status).toBe(400);
		expect((await postSubscribe({ locals, request: req('not json') } as any)).status).toBe(400);
		expect((await patchSubscribe({ locals, request: req({ endpoint: FCM, kindsOff: 'assigned' }) } as any)).status).toBe(400);
		expect((await postSubscribe({ locals, request: req({ pad: 'x'.repeat(9000) }) } as any)).status).toBe(413);
	});
	it('Send Test goes to the caller only, five a minute', async () => {
		keysOn();
		state.subs.push(row({ userId: 'u-test' }), row({ userId: 'u2', endpoint: APPLE }));
		const locals = { user: { _id: 'u-test', username: 'tester' } };
		for (let i = 0; i < 5; i++) expect((await postTest({ locals } as any)).status).toBe(200);
		expect((await postTest({ locals } as any)).status).toBe(429);
		expect(state.sends).toHaveLength(5);
		expect(state.sends.every((s) => s.endpoint === FCM && s.payload.title === 'Test Notification')).toBe(true);
	});
	it('the limiter lets calls through again after the window', () => {
		const allow = makeRateLimiter(2, 1000);
		expect([allow('a', 0), allow('a', 1), allow('a', 2), allow('b', 2), allow('a', 1001)]).toEqual([true, true, false, true, true]);
	});
});

describe('service worker (R6–R8)', () => {
	it('handles push and notificationclick only: no fetch handler and no cache', () => {
		const events = [...SERVICE_WORKER_SOURCE.matchAll(/addEventListener\('([a-z]+)'/g)].map((m) => m[1]).sort();
		expect(events).toEqual(['activate', 'install', 'notificationclick', 'push']);
		expect(SERVICE_WORKER_SOURCE).not.toMatch(/caches\.|respondWith|importScripts/);
	});
	it('is valid JavaScript', () => {
		expect(() => new Function('self', SERVICE_WORKER_SOURCE)).not.toThrow();
	});
});

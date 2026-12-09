import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFloorHelper } from '../lib/helper.mjs';

const KEY = 'test-floor-key-0123456789abcdef';
const ORIGIN = 'https://bioscale-operations-system-mongodb.vercel.app';
const config = { key: KEY, allowedOrigins: [ORIGIN, 'http://localhost:5176'] };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'floor-helper-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

async function start(opts = {}) {
	const helper = createFloorHelper({ config, ...opts });
	const servers = [];
	const ports = {};
	for (const listener of ['local', 'lan']) {
		const s = http.createServer((req, res) => void helper.handle(req, res, listener));
		await new Promise((r) => s.listen(0, '127.0.0.1', r));
		servers.push(s);
		ports[listener] = s.address().port;
	}
	const stop = async () => {
		helper.close();
		for (const s of servers) {
			s.closeAllConnections?.();
			await new Promise((r) => s.close(r));
		}
	};
	const url = (listener, p) => `http://127.0.0.1:${ports[listener]}${p}`;
	const runner = (p, init = {}) => fetch(url('lan', p), { ...init, headers: { 'x-floor-key': KEY, 'content-type': 'application/json', ...(init.headers ?? {}) } });
	const browser = (p, init = {}) => fetch(url('local', p), { ...init, headers: { origin: ORIGIN, 'content-type': 'application/json', ...(init.headers ?? {}) } });
	const postState = (s) => runner('/runner/state', { method: 'POST', body: JSON.stringify(s) }).then((r) => r.json());
	const control = (runId, action, by = { _id: 'u1', username: 'alejandro' }) =>
		browser(`/run/${runId}/control`, { method: 'POST', body: JSON.stringify({ action, by }) }).then(async (r) => ({ status: r.status, body: await r.json() }));
	return { helper, url, runner, browser, postState, control, stop };
}

const summary = (over = {}) => ({
	deviceId: 'ot2-b07',
	runId: 'run1',
	state: 'running',
	reason: null,
	controlSeq: 0,
	localControlSeq: 0,
	seq: 5,
	current: { ot2: { stepId: 'ot2.pick.1', label: 'Pick Up Tip' }, arm: null },
	carts: [],
	version: '0.6.0',
	at: Date.now(),
	...over
});

test('runner routes need the floor key', async () => {
	const h = await start();
	try {
		const r1 = await fetch(h.url('lan', '/runner/state'), { method: 'POST', body: '{}' });
		assert.equal(r1.status, 401);
		const r2 = await fetch(h.url('lan', '/runner/control?runId=x'), { headers: { 'x-floor-key': 'wrong' } });
		assert.equal(r2.status, 401);
		const r3 = await h.runner('/runner/state', { method: 'POST', body: JSON.stringify({}) });
		assert.equal(r3.status, 400);
	} finally {
		await h.stop();
	}
});

test('browser routes: local listener and an allowed Origin only; preflight answers Private Network Access', async () => {
	const h = await start();
	try {
		assert.equal((await fetch(h.url('local', '/health'))).status, 403);
		assert.equal((await fetch(h.url('local', '/health'), { headers: { origin: 'https://evil.example' } })).status, 403);
		assert.equal((await fetch(h.url('lan', '/health'), { headers: { origin: ORIGIN } })).status, 403);
		// The floor key does not open browser routes either.
		assert.equal((await fetch(h.url('lan', '/health'), { headers: { origin: ORIGIN, 'x-floor-key': KEY } })).status, 403);
		const pre = await fetch(h.url('local', '/run/run1/control'), {
			method: 'OPTIONS',
			headers: { origin: ORIGIN, 'access-control-request-method': 'POST', 'access-control-request-private-network': 'true' }
		});
		assert.equal(pre.status, 204);
		assert.equal(pre.headers.get('access-control-allow-origin'), ORIGIN);
		assert.equal(pre.headers.get('access-control-allow-private-network'), 'true');
		assert.match(pre.headers.get('access-control-allow-methods') ?? '', /POST/);
		assert.match(pre.headers.get('access-control-allow-headers') ?? '', /Content-Type/i);
		const health = await h.browser('/health');
		assert.equal(health.status, 200);
		assert.equal(health.headers.get('access-control-allow-origin'), ORIGIN);
		const body = await health.json();
		assert.equal(body.ok, true);
		assert.equal(body.runner, null);
	} finally {
		await h.stop();
	}
});

test('health names the runner and its run once it posts', async () => {
	const h = await start();
	try {
		const ans = await h.postState(summary());
		assert.deepEqual(ans, { ok: true, control: null });
		const body = await (await h.browser('/health')).json();
		assert.equal(body.runner.runId, 'run1');
		assert.equal(body.runner.deviceId, 'ot2-b07');
		assert.equal(body.runner.state, 'running');
		assert.ok(body.runner.ageMs >= 0 && body.runner.ageMs < 5000);
	} finally {
		await h.stop();
	}
});

test('controls: numbered per run, refused by the BIMS rules, acked by localControlSeq', async () => {
	const h = await start();
	try {
		assert.deepEqual(await h.control('run1', 'pause'), { status: 404, body: { error: 'Run Not Found' } });
		await h.postState(summary());
		assert.equal((await h.control('run1', 'pause', {})).status, 400);
		assert.deepEqual(await h.control('run1', 'jump'), { status: 400, body: { error: 'Unknown Action' } });
		assert.deepEqual(await h.control('run1', 'resume'), { status: 409, body: { error: 'Run Not Paused' } });
		assert.deepEqual(await h.control('run1', 'pause'), { status: 200, body: { seq: 1 } });
		assert.deepEqual(await h.control('run1', 'pause'), { status: 409, body: { error: 'Pause Already Sent' } });

		// The state answer piggy-backs the newest pending control.
		const ans = await h.postState(summary());
		assert.equal(ans.control.seq, 1);
		assert.equal(ans.control.action, 'pause');
		assert.equal(ans.control.by.username, 'alejandro');

		// The runner applies it: paused, localControlSeq 1 acks it.
		assert.deepEqual(await h.postState(summary({ state: 'paused', localControlSeq: 1, seq: 6 })), { ok: true, control: null });
		const view = await (await h.browser('/run/run1')).json();
		assert.equal(view.state.state, 'paused');
		assert.equal(view.controls.length, 1);
		assert.ok(view.controls[0].ackedAt);
		assert.equal(view.controls[0].by.username, 'alejandro');

		assert.deepEqual(await h.control('run1', 'retryTip:C4'), { status: 200, body: { seq: 2 } });
		assert.deepEqual(await h.control('run1', 'retryTip:D4'), { status: 409, body: { error: 'Grab Tip Already Sent' } });
		assert.deepEqual(await h.control('run1', 'resume'), { status: 200, body: { seq: 3 } });
		assert.deepEqual(await h.control('run1', 'stop'), { status: 200, body: { seq: 4 } });
		assert.deepEqual(await h.control('run1', 'resume'), { status: 409, body: { error: 'Stop Already Sent' } });
		// Recover after a Stop still goes; the same pending abort is not sent twice.
		assert.deepEqual(await h.control('run1', 'abort'), { status: 200, body: { seq: 5 } });
		assert.deepEqual(await h.control('run1', 'abort'), { status: 200, body: { seq: 5 } });

		await h.postState(summary({ state: 'stopped', localControlSeq: 5, seq: 9 }));
		assert.deepEqual(await h.control('run1', 'stop'), { status: 409, body: { error: 'Run Already Ended' } });
		assert.deepEqual(await h.control('run1', 'abort'), { status: 409, body: { error: 'Run Already Ended' } });
	} finally {
		await h.stop();
	}
});

test('runner control long-poll: next control after its seq, 204 at timeout', async () => {
	const h = await start();
	try {
		await h.postState(summary());
		const t0 = Date.now();
		const r0 = await h.runner('/runner/control?runId=run1&after=0&waitMs=150');
		assert.equal(r0.status, 204);
		assert.ok(Date.now() - t0 >= 100);

		const pending = h.runner('/runner/control?runId=run1&after=0&waitMs=5000');
		await new Promise((r) => setTimeout(r, 50));
		await h.control('run1', 'pause');
		const r1 = await pending;
		assert.equal(r1.status, 200);
		const c1 = await r1.json();
		assert.equal(c1.seq, 1);
		assert.equal(c1.action, 'pause');
		assert.equal(c1.by.username, 'alejandro');
		assert.equal(c1.by._id, 'u1'); // the operator's id reaches the runner, so the audit row names the user
		assert.ok(typeof c1.at === 'number');

		await h.control('run1', 'stop');
		// The next one after 1, not the newest.
		const r2 = await (await h.runner('/runner/control?runId=run1&after=0&waitMs=0')).json();
		assert.equal(r2.seq, 1);
		const r3 = await (await h.runner('/runner/control?runId=run1&after=1&waitMs=0')).json();
		assert.equal(r3.action, 'stop');
	} finally {
		await h.stop();
	}
});

test('run long-poll returns early on a state seq, a step change or a control, not on a keepalive', async () => {
	const h = await start();
	try {
		await h.postState(summary());
		const first = await (await h.browser('/run/run1?waitMs=5000')).json();
		assert.equal(first.state.seq, 5);
		const since = first.updatedAt;

		// A keepalive (same content, new clock) does not wake the poll.
		const t0 = Date.now();
		const p0 = h.browser(`/run/run1?after=5&since=${since}&waitMs=300`).then((r) => r.json());
		await new Promise((r) => setTimeout(r, 50));
		await h.postState(summary({ at: Date.now() + 1 }));
		await p0;
		assert.ok(Date.now() - t0 >= 250, 'keepalive must not wake the poll');

		// A step change does.
		const p1 = h.browser(`/run/run1?after=5&since=${since}&waitMs=5000`).then((r) => r.json());
		await new Promise((r) => setTimeout(r, 50));
		await h.postState(summary({ current: { ot2: { stepId: 'ot2.asp.1', label: 'Aspirate' }, arm: null } }));
		const v1 = await p1;
		assert.equal(v1.state.current.ot2.label, 'Aspirate');

		// A control does.
		const p2 = h.browser(`/run/run1?after=5&since=${v1.updatedAt}&waitMs=5000`).then((r) => r.json());
		await new Promise((r) => setTimeout(r, 50));
		await h.control('run1', 'pause');
		const v2 = await p2;
		assert.equal(v2.controls.length, 1);

		// A changed state seq answers at once.
		await h.postState(summary({ state: 'paused', seq: 6, localControlSeq: 1 }));
		const t1 = Date.now();
		const v3 = await (await h.browser(`/run/run1?after=5&waitMs=5000`)).json();
		assert.ok(Date.now() - t1 < 1000);
		assert.equal(v3.state.state, 'paused');
		assert.equal((await h.browser('/run/nope')).status, 404);

		// A run with no state seq yet still waits (no busy loop on after=).
		await h.postState(summary({ runId: 'run2', seq: null }));
		const t2 = Date.now();
		await h.browser('/run/run2?after=&since=99999999999999&waitMs=200');
		assert.ok(Date.now() - t2 >= 150);
	} finally {
		await h.stop();
	}
});

test('a helper restart mid-run keeps the run, its controls and the control seq', async () => {
	const stateFile = path.join(tmp, 'state.json');
	const a = await start({ stateFile });
	await a.postState(summary());
	await a.control('run1', 'pause');
	await a.stop();

	const b = await start({ stateFile });
	try {
		const view = await (await b.browser('/run/run1')).json();
		assert.equal(view.state.state, 'running');
		assert.equal(view.controls.length, 1);
		assert.deepEqual(await b.control('run1', 'pause'), { status: 409, body: { error: 'Pause Already Sent' } });
		assert.deepEqual(await b.control('run1', 'stop'), { status: 200, body: { seq: 2 } });
		const health = await (await b.browser('/health')).json();
		assert.equal(health.runner.runId, 'run1');
		const c = await (await b.runner('/runner/control?runId=run1&after=0&waitMs=0')).json();
		assert.equal(c.seq, 1);
	} finally {
		await b.stop();
	}
});

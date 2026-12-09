/**
 * Floor helper core (Floor Helper Contract v1): run state from the runner,
 * local controls from the Run page, long-polls both ways. No I/O beyond the
 * HTTP request it is handed and a small JSON snapshot on disk.
 *
 * Runner routes (x-floor-key, either listener):
 *   POST /runner/state          the runner's run summary; answers {ok, control}
 *   GET  /runner/control        long-poll for the next local control (204 at timeout)
 * Browser routes (127.0.0.1 listener, loopback peer, allowed Origin only):
 *   GET  /health
 *   GET  /run/:runId            long-poll for the run's state and local controls
 *   POST /run/:runId/control    a local control, refused by the BIMS rules
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { controlRefusal, isKnownAction, isTerminal } from './refusal.mjs';

export const VERSION = '1.0.0';
export const MAX_WAIT_MS = 20_000;
const MAX_BODY = 64 * 1024;
const KEEP_RUNS = 10;
const KEEP_RUN_MS = 7 * 24 * 3600_000;

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function clampWait(raw) {
	const n = Math.floor(Number(raw));
	if (!Number.isFinite(n) || n <= 0) return 0;
	return Math.min(n, MAX_WAIT_MS);
}

function keyMatches(given, key) {
	if (typeof given !== 'string' || !key) return false;
	const a = Buffer.from(given);
	const b = Buffer.from(key);
	return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function readBody(req) {
	return new Promise((resolve, reject) => {
		let size = 0;
		const parts = [];
		req.on('data', (c) => {
			size += c.length;
			if (size > MAX_BODY) {
				reject(Object.assign(new Error('Body Too Large'), { status: 413 }));
				req.destroy();
				return;
			}
			parts.push(c);
		});
		req.on('end', () => {
			const text = Buffer.concat(parts).toString('utf8');
			if (!text) return resolve({});
			try {
				resolve(JSON.parse(text));
			} catch {
				reject(Object.assign(new Error('Bad JSON'), { status: 400 }));
			}
		});
		req.on('error', reject);
	});
}

/** A summary without its clock stamp, to tell a keepalive from a change. */
function contentKey(summary) {
	const { at: _at, ...rest } = summary ?? {};
	return JSON.stringify(rest);
}

export function createFloorHelper({ config, stateFile = null, now = () => Date.now(), log = () => {} } = {}) {
	const allowed = new Set(config?.allowedOrigins ?? []);
	const key = String(config?.key ?? '');

	/** runId -> { runId, deviceId, state, receivedAt, updatedAt, controls:[...], nextSeq } */
	const runs = new Map();
	let runner = null; // { deviceId, runId, lastSeenAt, state }
	const runWaiters = new Map(); // runId -> Set<fn>   (browser long-polls)
	const controlWaiters = new Map(); // runId -> Set<fn> (runner long-polls)

	// ── snapshot ───────────────────────────────────────────────────────────
	let saveTimer = null;
	function load() {
		if (!stateFile) return;
		try {
			const snap = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
			runner = snap.runner ?? null;
			for (const r of snap.runs ?? []) if (r?.runId) runs.set(r.runId, r);
			log(`snapshot loaded: ${runs.size} run(s)`);
		} catch (e) {
			if (e?.code !== 'ENOENT') log(`snapshot not loaded: ${e?.message ?? e}`);
		}
	}
	function prune() {
		const t = now();
		const list = [...runs.values()].sort((a, b) => b.updatedAt - a.updatedAt);
		list.forEach((r, i) => {
			if (i >= KEEP_RUNS || t - r.updatedAt > KEEP_RUN_MS) runs.delete(r.runId);
		});
	}
	function saveNow() {
		if (!stateFile) return;
		saveTimer = null;
		try {
			prune();
			fs.mkdirSync(path.dirname(stateFile), { recursive: true });
			const tmp = `${stateFile}.tmp`;
			fs.writeFileSync(tmp, JSON.stringify({ version: VERSION, savedAt: now(), runner, runs: [...runs.values()] }));
			fs.renameSync(tmp, stateFile);
		} catch (e) {
			log(`snapshot not saved: ${e?.message ?? e}`);
		}
	}
	function save() {
		if (!stateFile || saveTimer) return;
		saveTimer = setTimeout(saveNow, 200);
		saveTimer.unref?.();
	}
	load();

	// ── waiters ────────────────────────────────────────────────────────────
	function wake(map, runId) {
		const set = map.get(runId);
		if (!set) return;
		map.delete(runId);
		for (const fn of set) fn();
	}
	function wait(map, runId, ms, res) {
		return new Promise((resolve) => {
			let set = map.get(runId);
			if (!set) map.set(runId, (set = new Set()));
			const done = () => {
				clearTimeout(timer);
				set.delete(done);
				res.off?.('close', done);
				resolve();
			};
			const timer = setTimeout(done, ms);
			set.add(done);
			res.on?.('close', done);
		});
	}

	// ── run state ──────────────────────────────────────────────────────────
	function getRun(runId) {
		return runs.get(runId) ?? null;
	}
	function ensureRun(runId, deviceId) {
		let r = runs.get(runId);
		if (!r) {
			r = { runId, deviceId: deviceId ?? null, state: null, receivedAt: 0, updatedAt: now(), controls: [], nextSeq: 1 };
			runs.set(runId, r);
		}
		return r;
	}
	const statusOf = (r) => String(r?.state?.state ?? 'queued');
	const pendingControls = (r) => r.controls.filter((c) => !c.ackedAt);
	const runnerControl = (c) => ({ seq: c.seq, action: c.action, by: { _id: c.by?._id ?? '', username: c.by?.username ?? '' }, at: c.at });

	/** POST /runner/state */
	function runnerState(body) {
		const runId = typeof body?.runId === 'string' && body.runId ? body.runId.slice(0, 64) : null;
		if (!runId) return { status: 400, body: { error: 'runId Required' } };
		const t = now();
		const deviceId = typeof body.deviceId === 'string' ? body.deviceId.slice(0, 64) : null;
		const r = ensureRun(runId, deviceId);
		let changed = contentKey(r.state) !== contentKey(body);
		r.state = body;
		r.receivedAt = t;
		if (deviceId) r.deviceId = deviceId;
		const upto = Number(body.localControlSeq);
		if (Number.isFinite(upto)) {
			for (const c of r.controls) {
				if (!c.ackedAt && c.seq <= upto) {
					c.ackedAt = t;
					changed = true;
				}
			}
		}
		runner = { deviceId, runId, lastSeenAt: t, state: body.state ?? null };
		if (changed) {
			r.updatedAt = t;
			wake(runWaiters, runId);
		}
		save();
		const pending = pendingControls(r);
		const newest = pending.length ? pending.reduce((a, b) => (b.seq > a.seq ? b : a)) : null;
		return { status: 200, body: { ok: true, control: newest ? runnerControl(newest) : null } };
	}

	/** GET /runner/control */
	async function runnerControlPoll(q, res) {
		const runId = q.get('runId');
		if (!runId) return { status: 400, body: { error: 'runId Required' } };
		const after = Number(q.get('after')) || 0;
		const waitMs = clampWait(q.get('waitMs'));
		const next = () => {
			const r = getRun(runId);
			const list = (r?.controls ?? []).filter((c) => c.seq > after);
			return list.length ? list.reduce((a, b) => (b.seq < a.seq ? b : a)) : null;
		};
		let c = next();
		if (!c && waitMs > 0) {
			await wait(controlWaiters, runId, waitMs, res);
			c = next();
		}
		return c ? { status: 200, body: runnerControl(c) } : { status: 204 };
	}

	function health() {
		const t = now();
		return {
			ok: true,
			version: VERSION,
			runner: runner ? { deviceId: runner.deviceId, runId: runner.runId, lastSeenAt: runner.lastSeenAt, ageMs: t - runner.lastSeenAt, state: runner.state } : null
		};
	}

	function runView(r) {
		return {
			state: r.state,
			controls: r.controls.map((c) => ({ seq: c.seq, action: c.action, at: c.at, by: c.by, ackedAt: c.ackedAt ?? null })),
			updatedAt: r.updatedAt,
			receivedAt: r.receivedAt,
			now: now()
		};
	}

	/** GET /run/:runId?after=<state.seq>&since=<updatedAt>&waitMs= */
	async function runPoll(runId, q, res) {
		let r = getRun(runId);
		if (!r) return { status: 404, body: { error: 'Run Not Found' } };
		const after = q.get('after');
		const since = q.get('since');
		const waitMs = clampWait(q.get('waitMs'));
		const fresh = (x) => {
			if (after == null) return true; // first read: answer at once
			if (String(x.state?.seq ?? '') !== after) return true;
			if (since != null && since !== '' && x.updatedAt > Number(since)) return true;
			return false;
		};
		if (!fresh(r) && waitMs > 0) {
			await wait(runWaiters, runId, waitMs, res);
			r = getRun(runId) ?? r;
		}
		return { status: 200, body: runView(r) };
	}

	/** POST /run/:runId/control */
	function runControl(runId, body) {
		const action = body?.action;
		if (!isKnownAction(action)) return { status: 400, body: { error: 'Unknown Action' } };
		const by = body?.by ?? {};
		const username = typeof by.username === 'string' ? by.username.trim().slice(0, 100) : '';
		const userId = typeof by._id === 'string' ? by._id.slice(0, 64) : '';
		if (!username || !userId) return { status: 400, body: { error: 'Not Signed In' } };
		const r = getRun(runId);
		if (!r || !r.state) return { status: 404, body: { error: 'Run Not Found' } };
		const status = statusOf(r);
		if (action === 'abort') {
			// Recover: no BIMS refusal rule; only an ended run refuses, and a pending abort is the same abort.
			if (isTerminal(status)) return { status: 409, body: { error: 'Run Already Ended' } };
			const same = r.controls.find((c) => c.action === 'abort' && !c.ackedAt);
			if (same) return { status: 200, body: { seq: same.seq } };
		} else {
			const refusal = controlRefusal(status, action, r.controls);
			if (refusal) return { status: 409, body: { error: refusal } };
		}
		const t = now();
		const c = { seq: r.nextSeq++, action, at: t, by: { _id: userId, username }, ackedAt: null };
		r.controls.push(c);
		r.updatedAt = t;
		log(`control ${runId} #${c.seq} ${action} by ${username}`);
		wake(controlWaiters, runId);
		wake(runWaiters, runId);
		saveNow();
		return { status: 200, body: { seq: c.seq } };
	}

	// ── HTTP ───────────────────────────────────────────────────────────────
	function corsHeaders(origin) {
		return {
			'Access-Control-Allow-Origin': origin,
			'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
			'Access-Control-Allow-Headers': 'Content-Type',
			'Access-Control-Allow-Private-Network': 'true',
			'Access-Control-Max-Age': '600',
			Vary: 'Origin'
		};
	}

	function send(res, status, body, extra = {}) {
		if (res.writableEnded) return;
		const headers = { 'Cache-Control': 'no-store', ...extra };
		if (body === undefined) {
			res.writeHead(status, headers);
			res.end();
			return;
		}
		res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
		res.end(JSON.stringify(body));
	}

	/**
	 * Handle one request. listener: 'local' (127.0.0.1) or 'lan'.
	 */
	async function handle(req, res, listener) {
		const url = new URL(req.url ?? '/', 'http://helper');
		const p = url.pathname;
		try {
			if (p.startsWith('/runner/')) {
				if (!keyMatches(req.headers['x-floor-key'], key)) return send(res, 401, { error: 'Unauthorized' });
				if (p === '/runner/state' && req.method === 'POST') {
					const r = runnerState(await readBody(req));
					return send(res, r.status, r.body);
				}
				if (p === '/runner/control' && req.method === 'GET') {
					const r = await runnerControlPoll(url.searchParams, res);
					return send(res, r.status, r.body);
				}
				return send(res, 404, { error: 'Not Found' });
			}

			// Browser routes: the local listener, a loopback peer, an allowed Origin.
			const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
			const local = listener === 'local' && LOOPBACK.has(req.socket?.remoteAddress ?? '');
			if (!local || !allowed.has(origin)) return send(res, 403, { error: 'Forbidden' });
			const cors = corsHeaders(origin);
			if (req.method === 'OPTIONS') return send(res, 204, undefined, cors);
			if (p === '/health' && req.method === 'GET') return send(res, 200, health(), cors);
			const m = /^\/run\/([^/]{1,64})(\/control)?$/.exec(p);
			if (m) {
				const runId = decodeURIComponent(m[1]);
				if (!m[2] && req.method === 'GET') {
					const r = await runPoll(runId, url.searchParams, res);
					return send(res, r.status, r.body, cors);
				}
				if (m[2] && req.method === 'POST') {
					const r = runControl(runId, await readBody(req));
					return send(res, r.status, r.body, cors);
				}
			}
			return send(res, 404, { error: 'Not Found' }, cors);
		} catch (e) {
			const status = Number(e?.status) || 500;
			if (status === 500) log(`error ${req.method} ${p}: ${e?.stack ?? e}`);
			return send(res, status, { error: status === 500 ? 'Helper Error' : e.message });
		}
	}

	function close() {
		if (saveTimer) {
			clearTimeout(saveTimer);
			saveNow();
		}
		for (const map of [runWaiters, controlWaiters]) for (const id of [...map.keys()]) wake(map, id);
	}

	return { handle, close, saveNow, health, _runs: runs };
}

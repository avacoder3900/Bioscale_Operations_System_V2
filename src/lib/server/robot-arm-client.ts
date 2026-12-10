// Outbound HTTP client for the robot-arm FastAPI server (on the Pi).
//
// Set ROBOT_ARM_BASE_URL (e.g. http://arm-pi:8000) and ROBOT_ARM_API_KEY
// in BIMS .env. The Pi-side env must have ROBOT_ARM_API_KEY matching.
//
// Two routes to the Pi (2026-10-19). The office uplink is Starlink and the
// Pi's Tailscale relay connection is reset every ~30 s, so the Funnel at
// ROBOT_ARM_BASE_URL fails for minutes-to-hours at a time. The Pi also runs a
// Cloudflare quick tunnel and registers its (changing) URL in
// robot_arm_endpoints via POST /api/robot-arm/tunnel. Requests go to whichever
// route last worked, tunnel first by default, and fall over to the other.
//
// Robot Arm Sets (2026-12-10, docs/agent/ROBOT-ARM-SETS-DESIGN.md Step 2): every
// call goes to one Set's Pi. armClient(set) builds that Set's client;
// robotArm is armClient(Set 1), falling back to the env above when no
// robot_arm_sets row exists. Caches are kept per Set.
//
// Floor-first (Step 9, robot-arm-floor-routes.ts): a BIMS with BIMS_ROLE=floor
// tries the Set's armPi.lanUrl before the tunnel and the Funnel. Without the
// flag, on Vercel, or with no lanUrl, the routes are exactly as before.

import { env } from '$env/dynamic/private';
import { connectDB } from './db/connection';
import { RobotArmEndpoint } from './db/models';
import { getRobotArmSet, setKeys, type RobotArmSetLike } from './robot-arm-set';
import { currentArmActor, recordArmMove, recordArmReading } from './robot-arm-move-log';
import { generateId } from './db/utils';
import { signArmRequestNow } from './arm-signing';
import { floorLanUrl, lanReachable, markLanDown } from './robot-arm-floor-routes';
import {
	FIRE_KINDS,
	SETTLING_KINDS,
	describeArmMove,
	isSettled,
	playFramesFromJsonl,
	servoReadings,
	type ArmMoveEntry,
	type ServoReading
} from '$lib/robot-arm/move-log';

interface FetchOptions {
	method?: 'GET' | 'POST' | 'DELETE' | 'PATCH' | 'PUT';
	body?: unknown;
	timeoutMs?: number;
	/** robotArmFetchRaw only: send these bytes as-is with this content type (a multipart protocol upload). */
	rawBody?: Uint8Array;
	contentType?: string;
}

// The Pi heartbeats its tunnel URL every 5 min. A row older than this is
// "stale": usually the tunnel (or the Pi) is gone, so it is no longer tried
// first. But the heartbeat can fail while the tunnel itself is fine (2026-10-20:
// the office DNS died, the Pi could not resolve BIMS for 8 h, and the arm showed
// unreachable while its tunnel answered). So a stale row is still tried, last,
// after the Funnel, up to TUNNEL_STALE_MAX_AGE_MS. A dead quick-tunnel URL fails
// fast (NXDOMAIN or Cloudflare 530), so the cost is one quick failed attempt.
const TUNNEL_MAX_AGE_MS = 15 * 60 * 1000;
const TUNNEL_STALE_MAX_AGE_MS = 48 * 60 * 60 * 1000;
const TUNNEL_CACHE_MS = 30_000;

// Retry limit (option D). Attempts alternate between routes and all share the
// caller's single timeoutMs budget, so a retry can never push a page past the
// adapter's 30 s maxDuration.
const MAX_ATTEMPTS = 3;
const RETRY_BACKOFF_MS = 300;

interface TunnelRoute {
	url: string;
	fresh: boolean;
}

/**
 * Where one Robot Arm Set's Pi is and how BIMS authenticates to it
 * (ROBOT-ARM-SETS-DESIGN Step 2, 2026-12-10). Built by armTarget() from a Set row,
 * or from today's env when there is none.
 */
export interface ArmTarget {
	/** Key of this target's caches: the set _id, or LEGACY_ARM_KEY with no set row. */
	key: string;
	setId: string | null;
	/** robot_arm_endpoints row holding the Pi's tunnel URL. Set 1 keeps 'tunnel'. */
	endpointId: string;
	/** The Pi's Funnel origin, as configured (trailing slash allowed). */
	funnelUrl: string | null;
	apiKey: string | null;
	/** The Pi on the floor network, tried first. Present only on the floor server (BIMS_ROLE=floor) for a Set with armPi.lanUrl. */
	lanUrl?: string;
}

/** Cache key used when no Robot Arm Set row exists yet (before the seed runs). */
export const LEGACY_ARM_KEY = 'legacy';
const LEGACY_ENDPOINT_ID = 'tunnel';

/**
 * The target for a Set, or today's behaviour when `set` is null:
 * ROBOT_ARM_BASE_URL, the 'tunnel' endpoint row and ROBOT_ARM_API_KEY.
 *
 * Set 1 (the one carrying `legacy` ids) keeps its 'tunnel' row, and
 * ROBOT_ARM_BASE_URL still wins over its stored funnelUrl until Step 10
 * retires the env var, so seeding it changes no route. Every Set sends the
 * shared ROBOT_ARM_API_KEY until per-Pi keys are issued (Decision 2).
 */
export function armTarget(set: RobotArmSetLike | null): ArmTarget {
	const apiKey = env.ROBOT_ARM_API_KEY || null;
	const envFunnel = env.ROBOT_ARM_BASE_URL || null;
	if (!set) return { key: LEGACY_ARM_KEY, setId: null, endpointId: LEGACY_ENDPOINT_ID, funnelUrl: envFunnel, apiKey };
	const legacyEndpoint = set.legacy?.endpointId || null;
	const ownFunnel = set.armPi?.funnelUrl || null;
	const lanUrl = floorLanUrl(set.armPi?.lanUrl);
	return {
		key: set._id,
		setId: set._id,
		endpointId: setKeys(set).endpointId,
		funnelUrl: legacyEndpoint ? (envFunnel ?? ownFunnel) : ownFunnel,
		apiKey,
		...(lanUrl ? { lanUrl } : {})
	};
}

/** Everything this instance remembers about one Pi, keyed by ArmTarget.key. */
interface ArmState {
	tunnelCache: { route: TunnelRoute | null; at: number } | null;
	lastGoodRoute: string | null;
	// Moves this instance has sent, and the newest one's before read: when a new
	// move starts while the last is still settling (a held jog), the new move's
	// before read is the last one's after read, so the bus is not read twice.
	moveSeq: number;
	latestBefore: { seq: number; reading: Promise<TimedReading> } | null;
}

const armStates = new Map<string, ArmState>();

function armState(key: string): ArmState {
	let s = armStates.get(key);
	if (!s) {
		s = { tunnelCache: null, lastGoodRoute: null, moveSeq: 0, latestBefore: null };
		armStates.set(key, s);
	}
	return s;
}

/** Forget the cached tunnel URL of one Set's Pi, or of every Pi when no key is given. */
export function invalidateTunnelCache(key?: string): void {
	for (const [k, s] of armStates) if (key === undefined || k === key) s.tunnelCache = null;
}

async function tunnelRoute(t: ArmTarget): Promise<TunnelRoute | null> {
	const st = armState(t.key);
	if (st.tunnelCache && Date.now() - st.tunnelCache.at < TUNNEL_CACHE_MS) return st.tunnelCache.route;
	let route: TunnelRoute | null = null;
	try {
		await connectDB();
		const row = (await RobotArmEndpoint.findById(t.endpointId).lean()) as {
			url?: string;
			registeredAt?: Date;
		} | null;
		const age = row?.registeredAt ? Date.now() - new Date(row.registeredAt).getTime() : Infinity;
		if (row?.url && age < TUNNEL_STALE_MAX_AGE_MS) {
			route = { url: row.url, fresh: age < TUNNEL_MAX_AGE_MS };
		}
	} catch {
		// A DB hiccup must not take the arm down with it; use the Funnel alone.
		route = null;
	}
	st.tunnelCache = { route, at: Date.now() };
	return route;
}

async function armRoutes(t: ArmTarget): Promise<string[]> {
	const routes: string[] = [];
	const tunnel = await tunnelRoute(t);
	if (tunnel?.fresh) routes.push(tunnel.url);
	const funnel = t.funnelUrl?.replace(/\/$/, '');
	if (funnel) routes.push(funnel);
	if (tunnel && !tunnel.fresh) routes.push(tunnel.url);
	const lastGoodRoute = armState(t.key).lastGoodRoute;
	if (lastGoodRoute && routes.includes(lastGoodRoute)) {
		routes.sort((a, b) => (a === lastGoodRoute ? -1 : b === lastGoodRoute ? 1 : 0));
	}
	// Floor server only: the LAN goes first while a TCP probe says the Pi answers there.
	if (t.lanUrl && (await lanReachable(t.lanUrl))) routes.unshift(t.lanUrl);
	if (!routes.length) {
		throw new Error(t.setId ? `Robot Arm Set ${t.setId} has no route to its Pi` : 'ROBOT_ARM_BASE_URL not set in env');
	}
	return routes;
}

function currentRouteOf(t: ArmTarget): string | null {
	return armState(t.key).lastGoodRoute ?? t.funnelUrl ?? null;
}

// Failed before the request could have reached the Pi, so even a motion or
// GPIO command is safe to send again on another route. The Funnel's failure
// mode (ingress drops the TLS handshake) lands here as ECONNRESET with this
// message.
function failedBeforeSend(err: unknown): boolean {
	const cause = (err as { cause?: { code?: string; message?: string } })?.cause;
	const code = cause?.code ?? '';
	const msg = `${(err as Error)?.message ?? ''} ${cause?.message ?? ''}`;
	return (
		['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT'].includes(code) ||
		/before secure TLS connection was established/i.test(msg)
	);
}

function isAbort(err: unknown): boolean {
	return (err as Error)?.name === 'AbortError' || (err as Error)?.name === 'TimeoutError';
}

// Cloudflare's own error pages, not the Pi's answer. 530 means the tunnel had
// no connection to the Pi at all, so the request never arrived and any method
// may retry. 502-504 may have reached the Pi, so only reads retry on those.
function routeFailed(res: Response, idempotent: boolean): boolean {
	if (!res.headers.get('cf-ray')) return false;
	if (res.status === 530) return true;
	return idempotent && [502, 503, 504].includes(res.status);
}

async function armRequest(
	t: ArmTarget,
	path: string,
	init: { method: string; headers: Record<string, string>; body?: string },
	timeoutMs: number
): Promise<Response> {
	const idempotent = init.method === 'GET';
	const routes = await armRoutes(t);
	const st = armState(t.key);
	const deadline = Date.now() + timeoutMs;
	let lastErr: unknown = new Error('fetch failed');
	let next = 0;

	for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
		// ARM-SIGN-1: a fresh signature per attempt (the Pi refuses a reused nonce).
		// Signs the path only, as the Pi sees it; x-api-key still goes along. Never waits
		// on the key: until it is loaded the call goes unsigned (Pi mode "either").
		const sig = signArmRequestNow({ method: init.method, url: path, body: init.body });
		const remaining = deadline - Date.now();
		if (remaining <= 0) break;
		const base = routes[next++ % routes.length];
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), remaining);
		try {
			const res = await fetch(`${base}${path}`, { ...init, headers: { ...init.headers, ...sig }, signal: controller.signal });
			if (routeFailed(res, idempotent)) {
				lastErr = new Error(`fetch failed (route ${new URL(base).host} returned ${res.status})`);
				await res.body?.cancel().catch(() => {});
				continue;
			}
			st.lastGoodRoute = base;
			return res;
		} catch (err) {
			lastErr = err;
			// A failed LAN route is out for this call and the next LAN_DOWN_MS; the next attempt takes the next route.
			if (base === t.lanUrl) {
				markLanDown(base);
				if (routes.length > 1) {
					routes.splice(routes.indexOf(base), 1);
					next--;
				}
			}
			// A timeout spent the whole budget; a mid-request failure on a
			// mutation may already have reached the Pi. Neither retries.
			if (isAbort(err) || (!idempotent && !failedBeforeSend(err))) break;
			if (st.lastGoodRoute === base) st.lastGoodRoute = null;
			await new Promise((r) => setTimeout(r, Math.min(RETRY_BACKOFF_MS, Math.max(0, deadline - Date.now()))));
		} finally {
			clearTimeout(timer);
		}
	}
	throw lastErr;
}

/**
 * Every Pi call goes through here. A POST that moves the arm is written to
 * the Movement Log (robot_arm_moves) once the Pi answers or fails; reads go
 * straight through.
 *
 * Readings around each move (2026-11-06): the servos are read (GET /servos)
 * just before the move is sent — except Stop, which never waits — and again
 * once the arm has settled, each read its own log row. The before read costs
 * one Pi round trip per move; the after read runs once the answer is back,
 * so the caller does not wait for it.
 *
 * Conveyor Belt and Trapdoor Solenoid fires are logged without readings (no
 * servo moves). A play of a Pi recording by name (not one BIMS built, which
 * comes with its JSONL) has its row written once the recording is read back,
 * after the answer, so the row keeps every frame.
 */
async function armFetch<T>(t: ArmTarget, path: string, opts: FetchOptions = {}): Promise<T> {
	const method = opts.method ?? 'GET';
	if (method === 'GET') return armFetchJson<T>(t, path, opts);
	const planned = process.env.VITEST ? null : describeArmMove(method, path, opts.body, null);
	if (!planned || FIRE_KINDS.has(planned.kind)) return sendArmCommand<T>(t, path, method, opts);

	const st = armState(t.key);
	const moveId = generateId();
	const seq = ++st.moveSeq;
	let before: Promise<TimedReading> | null = null;
	if (planned.kind !== 'stop') {
		before = readServosTimedAt(t);
		st.latestBefore = { seq, reading: before };
		await before;
	}
	const startedAt = Date.now();
	let entry: ArmMoveEntry | null = null;
	let failure: unknown = null;
	try {
		const data = await armFetchJson<T>(t, path, opts);
		if (planned.kind === 'play' && !currentArmActor()?.play) {
			entry = describeArmMove(method, path, opts.body, data);
			afterResponse(recordPiRecordingPlay(t, method, path, opts.body, data, startedAt, moveId));
		} else entry = await recordArmMove(method, path, opts.body, data, null, startedAt, moveId, null, t.setId);
		return data;
	} catch (err) {
		failure = err;
		entry = await recordArmMove(method, path, opts.body, null, err, startedAt, moveId, null, t.setId);
		throw err;
	} finally {
		const e = entry ?? planned;
		afterResponse(readingsAround(t, e, moveId, seq, before, startedAt, !failure));
	}
}

/** A play of a recording on the Pi: read it back and log the play with its frames (without them if the read fails). */
async function recordPiRecordingPlay(t: ArmTarget, method: string, path: string, body: unknown, data: unknown, startedAt: number, moveId: string): Promise<void> {
	const source = (body as { source?: unknown } | null)?.source;
	let frames = null;
	if (typeof source === 'string' && source) {
		try {
			const stem = recordingStem(source.split('/').pop() ?? source);
			const exp = await armFetchJson<RecordingExport>(t, `/recordings/${encodeURIComponent(stem)}/export`, { timeoutMs: 20000 });
			frames = typeof exp?.jsonl === 'string' ? playFramesFromJsonl(exp.jsonl) : null;
		} catch (err) {
			console.warn('[arm-move-log] recording read-back failed:', err instanceof Error ? err.message : err);
		}
	}
	await recordArmMove(method, path, body, data, null, startedAt, moveId, frames, t.setId);
}

async function sendArmCommand<T>(t: ArmTarget, path: string, method: string, opts: FetchOptions): Promise<T> {
	const startedAt = Date.now();
	try {
		const data = await armFetchJson<T>(t, path, opts);
		await recordArmMove(method, path, opts.body, data, null, startedAt, undefined, null, t.setId);
		return data;
	} catch (err) {
		await recordArmMove(method, path, opts.body, null, err, startedAt, undefined, null, t.setId);
		throw err;
	}
}

export interface TimedReading {
	at: number;
	ms: number;
	readings: ServoReading[] | null;
	error: string | null;
}

const READ_TIMEOUT_MS = 1500;
/** The after read gives up waiting for the arm to stop after this long. */
const SETTLE_BUDGET_MS = 4000;
const SETTLE_POLL_MS = 250;

async function readServosTimedAt(t: ArmTarget): Promise<TimedReading> {
	const at = Date.now();
	try {
		const raw = await armFetchJson<unknown>(t, '/servos', { timeoutMs: READ_TIMEOUT_MS });
		const readings = servoReadings(raw);
		return { at, ms: Date.now() - at, readings, error: readings ? null : 'GET /servos gave no servos' };
	} catch (err) {
		return { at, ms: Date.now() - at, readings: null, error: err instanceof Error ? err.message : String(err) };
	}
}

async function readServoRegistersAt(t: ArmTarget): Promise<{ raw: unknown; error: string | null }> {
	try {
		return { raw: await armFetchJson<unknown>(t, '/servos/state', { timeoutMs: 2500 }), error: null };
	} catch (err) {
		return { raw: null, error: err instanceof Error ? err.message : String(err) };
	}
}

async function readServoTraceAt(t: ArmTarget, ms: number, hz: number): Promise<{ raw: unknown; error: string | null }> {
	try {
		return { raw: await armFetchJson<unknown>(t, `/servos/trace?ms=${ms}&hz=${hz}`, { timeoutMs: ms + 8000 }), error: null };
	} catch (err) {
		return { raw: null, error: err instanceof Error ? err.message : String(err) };
	}
}

async function readReplayMeasuredAt(t: ArmTarget, runId: string): Promise<{ raw: unknown; error: string | null }> {
	try {
		return { raw: await armFetchJson<unknown>(t, `/replay/measured/${encodeURIComponent(runId)}`, { timeoutMs: 10000 }), error: null };
	} catch (err) {
		return { raw: null, error: err instanceof Error ? err.message : String(err) };
	}
}

/** Keep a promise running after the response on Vercel (its request context's waitUntil); elsewhere it just runs. */
export function afterResponse(p: Promise<unknown>): void {
	const ctx = (globalThis as Record<symbol, { get?: () => { waitUntil?: (p: Promise<unknown>) => void } } | undefined>)[
		Symbol.for('@vercel/request-context')
	]?.get?.();
	ctx?.waitUntil?.(p);
	p.catch(() => {});
}

async function readingsAround(
	t: ArmTarget,
	e: ArmMoveEntry,
	moveId: string,
	seq: number,
	before: Promise<TimedReading> | null,
	sentAt: number,
	sent: boolean
): Promise<void> {
	const st = armState(t.key);
	const servo = e.servo;
	const watch = servo != null ? [servo] : e.goals ? Object.keys(e.goals).map(Number) : null;
	if (before) {
		const b = await before;
		await recordArmReading({ phase: 'before', moveId, at: b.at, durationMs: b.ms, readings: b.readings, error: b.error, servo, setId: t.setId });
	}
	if (!SETTLING_KINDS.has(e.kind)) return;
	let prev: ServoReading[] | null = null;
	let last: TimedReading | null = null;
	let note: string | null = null;
	let settledMs: number | null = null;
	// A refused command moved nothing: one read is the after.
	if (!sent) last = await readServosTimedAt(t);
	else {
		while (Date.now() - sentAt < SETTLE_BUDGET_MS) {
			await new Promise((r) => setTimeout(r, SETTLE_POLL_MS));
			if (st.moveSeq !== seq && st.latestBefore && st.latestBefore.seq > seq) {
				last = await st.latestBefore.reading;
				note = 'Next Move Started';
				break;
			}
			const r = await readServosTimedAt(t);
			if (!r.readings) {
				last ??= r;
				continue;
			}
			last = r;
			if (prev && isSettled(prev, r.readings, watch)) {
				settledMs = r.at - sentAt;
				break;
			}
			prev = r.readings;
		}
		if (settledMs == null && !note && last?.readings) note = 'Still Moving';
	}
	if (!last) return;
	await recordArmReading({
		phase: 'after',
		moveId,
		at: last.at,
		durationMs: last.ms,
		readings: last.readings,
		error: last.error,
		servo,
		goal: e.goal,
		settledMs,
		note,
		setId: t.setId
	});
}

async function armFetchJson<T>(t: ArmTarget, path: string, opts: FetchOptions): Promise<T> {
	const apiKey = t.apiKey;
	if (!apiKey) throw new Error('ROBOT_ARM_API_KEY not set in env');

	const res = await armRequest(
		t,
		path,
		{
			method: opts.method ?? 'GET',
			headers: {
				'Content-Type': 'application/json',
				'x-api-key': apiKey
			},
			body: opts.body ? JSON.stringify(opts.body) : undefined
		},
		opts.timeoutMs ?? 5000
	);
	const text = await res.text();
	let data: unknown = null;
	try {
		data = text ? JSON.parse(text) : null;
	} catch {
		// Proxy error pages (Cloudflare, Tailscale) are HTML; report the status, not a parse error.
		if (res.ok) throw new Error(`robot-arm ${res.status}: response was not JSON`);
	}
	if (!res.ok) {
		const detail =
			typeof data === 'object' && data && 'detail' in data
				? (data as { detail: unknown }).detail
				: text.slice(0, 200);
		throw new Error(
			`robot-arm ${res.status}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`
		);
	}
	return data as T;
}

export interface ArmRawResponse {
	status: number;
	ok: boolean;
	headers: Headers;
	text: string;
}

/**
 * A Pi call whose answer is passed through as-is — status, headers and body —
 * for the OT-2 proxy (/ot2/api/…, 2026-11-06), where the robot's own status
 * code is the point. Transport failures still throw; HTTP errors do not.
 */
async function armFetchRaw(t: ArmTarget, path: string, opts: FetchOptions = {}): Promise<ArmRawResponse> {
	const apiKey = t.apiKey;
	if (!apiKey) throw new Error('ROBOT_ARM_API_KEY not set in env');
	const res = await armRequest(
		t,
		path,
		{
			method: opts.method ?? 'GET',
			headers: { 'Content-Type': opts.contentType ?? 'application/json', 'x-api-key': apiKey },
			body: (opts.rawBody as unknown as string | undefined) ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined)
		},
		opts.timeoutMs ?? 5000
	);
	return { status: res.status, ok: res.ok, headers: res.headers, text: await res.text() };
}

/**
 * Fetch raw (non-JSON) bytes from the Pi — currently only camera JPEGs.
 *
 * Deliberately separate from armFetch, which JSON.parses every body and
 * would corrupt a JPEG. Returns the bytes plus the upstream content type so
 * the proxy route can pass both through unchanged; nothing here re-encodes.
 */
async function armFetchBytes(
	t: ArmTarget,
	path: string,
	opts: { timeoutMs?: number } = {}
): Promise<{ bytes: ArrayBuffer; contentType: string }> {
	const apiKey = t.apiKey;
	if (!apiKey) throw new Error('ROBOT_ARM_API_KEY not set in env');

	const res = await armRequest(
		t,
		path,
		{ method: 'GET', headers: { 'x-api-key': apiKey } },
		opts.timeoutMs ?? 5000
	);
	if (!res.ok) {
		// Error bodies from FastAPI are small JSON/text, safe to read as text.
		const text = await res.text().catch(() => '');
		throw new Error(`robot-arm ${res.status}: ${text.slice(0, 200)}`);
	}
	return {
		bytes: await res.arrayBuffer(),
		contentType: res.headers.get('content-type') ?? 'image/jpeg'
	};
}

// Typed convenience wrappers for the Pi endpoints we use.
//
// Match shapes in the Pi's app.py (services/robot-arm/tests_local/fixtures/live_pi_2026-12-09/app.py):
//   POST /teleop/start  body: TeleopRequest
//   POST /record/start  body: RecordRequest
//   POST /replay/start  body: ReplayRequest
//   POST /sessions/stop
//   GET  /sessions/active
//   GET  /recordings

export interface TriggeredBy {
	_id: string;
	username: string;
}

export interface ActiveSession {
	active: { run_id: string; kind: string } | null;
}

export interface SessionStarted {
	run_id: string;
	kind: 'teleop' | 'record' | 'replay';
}

export interface RecordingSidecar {
	schema_version: number;
	frame_count: number;
	lot_id?: string;
	manufacturing_step?: string;
	recorded_during_run_id?: string;
	operator?: string;
	started_at_iso?: string;
	rate_hz?: number;
	run_id?: string;
}

export interface RecordingMeta {
	name: string;
	path: string;
	size_bytes: number;
	modified: string;
	// Provenance sidecar; null for legacy recordings without one.
	meta?: RecordingSidecar | null;
}

export function recordingStem(name: string): string {
	return name.replace(/\.jsonl$/i, '');
}

export interface RecordingExport {
	name: string;
	jsonl: string;
	meta: RecordingSidecar | null;
}

interface ProvenanceFields {
	lot_id?: string;
	manufacturing_step?: string;
	recorded_during_run_id?: string;
}

// GET /servos — raw follower state per servo (no IK needed). `load` is the
// STS3215's signed present load (~±1000); `position` is the raw encoder step.
export interface ServoState {
	id: number;
	/** Joint name from the Pi's hardware.yaml (shoulder_pan, …). Absent from older Pi builds. */
	name?: string;
	position: number;
	speed: number;
	load: number;
	voltage: number;
	temperature: number;
	torque: boolean;
}

export interface PortCandidate {
	port: string;
	serial_number: string;
	vid_pid: string;
	description: string;
	expected_role: 'leader' | 'follower' | null;
}

// GET /health/preflight — the Pi's own readiness assessment. Every check
// carries a human-readable `detail`; `diagnosis` names the concrete fix when
// a port is misconfigured. We render both verbatim rather than re-deriving
// them in TypeScript, so the two can't drift.
export interface PreflightCheck {
	ok: boolean;
	detail: string;
	configured?: string;
	value?: boolean;
}

export interface ArmPreflight {
	ok: boolean;
	service: string;
	version: string;
	checks: {
		fastapi?: PreflightCheck;
		api_key_configured?: PreflightCheck;
		leader_port?: PreflightCheck;
		follower_port?: PreflightCheck;
		// dry_run.ok is always true — dry-run vs live is a config choice, not a
		// fault. The state we care about is `value`.
		dry_run?: PreflightCheck;
	};
	candidates?: PortCandidate[];
	diagnosis?: string;
	active: { run_id: string; kind: string } | null;
}

export interface GpioPulseResult {
	pins: number[];
	ms: number;
	gap_ms?: number;
	simulated: boolean;
	elapsed_ms: number;
}

export interface GpioStatus {
	/** last / last_on: the pin's newest change and newest "on" (gpio_events.py, 2026-11-24); absent on an older Pi. */
	pins: Record<string, { state: number; last?: GpioPinEvent | null; last_on?: GpioPinEvent | null }>;
	read_at?: string | null;
	/** The Pi keeps its pin changes (GET /gpio/events). */
	events?: boolean;
	simulated: boolean;
	busy: boolean;
	allowed_pins?: number[];
	max_pulse_ms?: number;
	/** The Pi's replay fires `fire` frames (replay_settle.py, 2026-10-28); absent on an older Pi. */
	replay_fire?: boolean;
	/** The Pi's replay sets a step's own P / D / I (`gains` frames, 2026-11-19); absent on an older Pi. */
	replay_gains?: boolean;
}

export interface GpioPinEvent {
	id?: string;
	at: string;
	pin?: number;
	state: number | null;
	source: string;
	ms?: number;
	held_ms?: number;
	run_id?: string;
	loop_id?: string;
	note?: string;
}

// Conveyor belt on BCM 22 (pin 15). A pulse is fire-and-forget on the Pi, so
// every route answers with the current status rather than waiting it out.
export interface ConveyorStatus {
	pin: number;
	state: number;
	running: boolean;
	phase: 'delay' | 'on' | null;
	ms: number | null;
	delay_ms: number | null;
	ends_in_ms: number | null;
	max_pulse_ms: number;
	simulated: boolean;
	stopped?: boolean;
	/** The replay's own conveyor step is driving the belt (move-set fire step). */
	replay_busy?: boolean;
	/** The Pi's replay fires conveyor steps (conveyor.py + replay_settle.py, 2026-11-04). */
	replay_fire?: boolean;
}

export interface SyncZeroRecord {
	version: string;
	captured_at: string;
	captured_by: TriggeredBy | null;
	joint_names: string[];
	leader_positions: number[];
	follower_positions: number[];
	follower_min: number[];
	follower_max: number[];
}

export interface CalibrationStatus {
	saved: SyncZeroRecord | null;
	live: {
		leader_positions: (number | null)[];
		follower_positions: (number | null)[];
		joint_names: string[];
	} | null;
	deltas: {
		leader: (number | null)[];
		follower: (number | null)[];
	} | null;
	live_error?: string;
}

// ---------------------------------------------------------------------------
// Multi-pose joint map (v2 calibration)
//
// Sync-zero above captures ONE matched pose and can only ever produce an
// offset. The joint map captures several poses across each joint's travel and
// least-squares fits a per-joint scale + offset, which is what actually
// corrects the leader/follower gearing mismatch (1/345 vs 1/191 vs 1/147).
// ---------------------------------------------------------------------------

/**
 * Per-joint trustworthiness of the fitted slope. Mirrors `_fit_one` in
 * src/utils/joint_map.py on the Pi. Anything other than `ok` means that
 * joint fell back to scale=1.0 (mirror) with an averaged offset — safe, but
 * not calibrated. The UI must say which, and why.
 */
export type JointFitStatus =
	| 'ok'
	| 'no_fit'
	| 'single_pose'
	| 'insufficient_range'
	| 'implausible_scale';

export interface CapturedPose {
	index: number;
	captured_at: string;
	captured_by: TriggeredBy | null;
	leader: number[];
	follower: number[];
}

export interface JointMapFit {
	scale: number[];
	offset: number[];
	residual_max: number[];
	status: JointFitStatus[];
	joint_names: string[];
	n_poses: number;
	fitted_at: string;
}

export interface JointMapRecord {
	version: string;
	joint_names: string[];
	poses: CapturedPose[];
	fit: JointMapFit;
}

export interface JointMapStatus {
	map: JointMapRecord | null;
	live: {
		joint_names: string[];
		leader: (number | null)[];
		follower: (number | null)[];
		predicted_follower: (number | null)[];
		/** follower − predicted. Growing with travel ⇒ scale still wrong. */
		tracking_error: (number | null)[];
	} | null;
	live_error: string | null;
}

// Camera status, mirroring robot-arm/src/server/cameras.py CameraWorker.status().
// Every field here is reported by the Pi; none of it is inferred or persisted.
export interface CameraStatus {
	name: string;
	/** Resolved V4L2 node even while idle (cameras.py peek_device, sysfs only). */
	device: string | null;
	/** idle = node found, worker not started (starts on the first snapshot/stream request, never on a status poll). Absent on a cameras.py older than 2026-10-22. */
	state?: 'running' | 'idle' | 'absent' | 'error';
	running: boolean;
	requested: { width: number; height: number; fps: number; quality: number };
	/** [h, w, channels] of the last decoded frame; null before the first frame. */
	actual_size: number[] | null;
	frames: number;
	last_frame_age_s: number | null;
	stale: boolean;
	error: string | null;
}

// GET /health/thermal — mirrors robot-arm/src/server/thermal.py: SoC
// temperature, the firmware's throttle flags (now / since boot), clock and
// the service's own CPU use. `level` is the Pi's own summary.
export interface ArmThermal {
	temp_c: number | null;
	level: 'ok' | 'warm' | 'hot' | 'critical';
	throttled_hex: string | null;
	/** Active right now: 'throttled' | 'freq_capped' | 'soft_temp_limit' | 'under_voltage'. */
	now: string[];
	/** Same names with `_occurred`: ever, since boot. */
	since_boot: string[];
	clock_mhz: number | null;
	clock_max_mhz: number | null;
	load_1m: number | null;
	/** This service's CPU use since the previous sample, % of one core (threads add up). */
	service_cpu_pct: number | null;
	fan_rpm: number | null;
	uptime_s: number | null;
	thresholds: { warm_c: number; hot_c: number; critical_c: number };
	/** Which Wi-Fi the Pi is on (nmcli on the Pi). Absent from a thermal.py older than 2026-10-22. */
	network?: ArmNetwork | null;
	sampled_at: number;
}

export interface ArmNetwork {
	iface: string;
	/** null when the interface is up but not associated, or nmcli could not be read (see source). */
	ssid: string | null;
	/** NetworkManager connection profile name (e.g. netplan-wlan0-Fannin_WIFI). */
	connection: string | null;
	signal_pct: number | null;
	freq_mhz: number | null;
	ip: string | null;
	/** ARM_WIFI_EXPECTED_SSID in the Pi's .env; the chip turns amber when ssid differs. */
	expected_ssid: string | null;
	/** 'nmcli', or 'unavailable: <reason>'. */
	source: string | null;
}

// AprilTag detection, mirroring robot-arm/src/server/apriltags.py (ARM-05).
export interface AprilTagDetectRequest {
	/** tag id → black-square edge, mm. Tags without a size come back with pose null. */
	tag_sizes_mm?: Record<string, number>;
	default_size_mm?: number | null;
	include_frame?: boolean;
	depth?: boolean;
	/** Distinct consecutive frames to average each tag's corners over (1..10; the Pi's default is 1). */
	frames?: number;
	/** Distinct consecutive frames averaged pixel by pixel into each image before detecting (1..60; 2026-10-28, ignored by an older Pi). */
	average?: number;
}

export interface AprilTagDetectResponse {
	available: boolean;
	reason: string | null;
	family?: string;
	detector?: string;
	/** Corner refinement in use: 'apriltag' (default since 2026-10-23), 'subpix' or 'none'. */
	refine?: string;
	upscale?: number;
	frame?: { width: number; height: number };
	/** 'raw' = detected on the sensor's own luma (cameras.current()); 'jpeg' = decoded from the snapshot route (older Pi). */
	frame_source?: 'raw' | 'jpeg';
	frames_used?: number;
	/** Frames stacked into each detected image (the smallest stack when frames_used > 1); absent from a Pi before 2026-10-28. */
	frames_averaged?: number;
	/** Time spent capturing the stacks, ms. */
	capture_ms?: number;
	/** Mean |last - first| luma over a stack (0-255); ~0 when the scene held still. null with one frame. */
	motion_luma?: number | null;
	intrinsics?: { fx: number; fy: number; cx: number; cy: number; dist?: number[]; source: 'realsense' | 'env' | 'nominal' };
	tags: {
		id: number;
		/** Normalised [x, y]. */
		center: [number, number];
		/** Normalised, tag order TL, TR, BR, BL. */
		corners: [number, number][];
		size_mm: number | null;
		/**
		 * Camera frame (x right, y down, z out of the lens): t in mm, R row-major.
		 * `alt` is the solver's other planar pose (toward/away ambiguity) when it has one.
		 */
		pose: { t_mm: [number, number, number]; R: number[]; reproj_px: number; alt?: { t_mm: [number, number, number]; R: number[]; reproj_px: number } | null } | null;
		depth_mm: number | null;
		margin: number | null;
		/** Frames (of frames_used) this tag was seen in; absent from a Pi before 2026-10-23. */
		frames_seen?: number;
		/** Mean standard deviation of the 8 corner coordinates across those frames, px; null with one frame. */
		jitter_px?: number | null;
	}[];
	/** The exact JPEG the tags were found in, when include_frame was set. */
	frame_jpeg_b64?: string;
	elapsed_ms?: number;
}

// UVC camera controls, mirroring robot-arm/src/server/camera_controls.py.
// Every range here is what the camera itself reports through v4l2-ctl; BIMS
// never invents a limit.
export interface CameraControl {
	/** v4l2 control name, e.g. exposure_time_absolute. */
	id: string;
	type: 'int' | 'bool' | 'menu';
	min: number | null;
	max: number | null;
	step: number | null;
	default: number | null;
	value: number | null;
	/** Menu label of the current value, when the control is a menu. */
	value_label: string | null;
	/** v4l2 flags, e.g. 'inactive' while an auto switch gates this control. */
	flags: string[];
	/** Menu index → label, for menu controls. */
	menu: Record<string, string> | null;
	/** Unit of the raw value ('x100 us', 'K', ...) or ''. */
	unit: string;
	hint: string;
}

export interface CameraControlsResponse {
	available: boolean;
	reason: string | null;
	camera: string;
	device: string | null;
	source: string;
	controls: CameraControl[];
	/** The set re-applied by the Pi on every device open (calibrations/camera_controls.json). */
	saved: Record<string, number>;
	saved_file: string;
	applied?: string[];
	rejected?: Record<string, string>;
}

// Depth stream mode, mirroring depth.py GET/POST /depth/config (2026-10-23).
export interface DepthStreamStatus {
	device: string | null;
	running: boolean;
	mode: string;
	width: number;
	height: number;
	fps: number;
	measured_fps: number | null;
	frame_bytes: number;
	frames: number;
	last_frame_age_s: number | null;
	stale: boolean;
	child_pid: number | null;
	/** The v4l2-ctl reader child's CPU since the previous status read, % of one core. */
	child_cpu_pct: number | null;
	error: string | null;
}

export interface DepthConfig {
	mode: '480p' | '720p';
	width: number;
	height: number;
	fps: number;
	modes: Record<string, [number, number]>;
	fps_choices: number[];
	persisted: boolean;
	file: string;
	status: DepthStreamStatus;
	changed?: boolean;
}

/**
 * The Pi client of one Robot Arm Set (ROBOT-ARM-SETS-DESIGN Step 2, 2026-12-10).
 * `resolve` gives the target on every call; `initial` is the target
 * currentRoute() reports before the first call.
 */
function buildArmClient(resolve: () => Promise<ArmTarget>, initial: () => ArmTarget) {
	let last: ArmTarget | null = null;
	const target = async (): Promise<ArmTarget> => (last = await resolve());
	const robotArmFetch = async <T>(path: string, opts: FetchOptions = {}): Promise<T> => armFetch<T>(await target(), path, opts);
	const robotArmFetchBytes = async (path: string, opts: { timeoutMs?: number } = {}) => armFetchBytes(await target(), path, opts);
	const client = {
		/** The target this client's next call goes to. */
		target,
		/** The route the last successful request to this Pi used, for display/logs. */
		currentRoute: (): string | null => currentRouteOf(last ?? initial()),
		fetch: robotArmFetch,
		fetchRaw: async (path: string, opts: FetchOptions = {}): Promise<ArmRawResponse> => armFetchRaw(await target(), path, opts),
		fetchBytes: robotArmFetchBytes,
		readServosTimed: async (): Promise<TimedReading> => readServosTimedAt(await target()),
		readServoRegisters: async () => readServoRegistersAt(await target()),
		readServoTrace: async (ms: number, hz: number) => readServoTraceAt(await target(), ms, hz),
		readReplayMeasured: async (runId: string) => readReplayMeasuredAt(await target(), runId),
		getActive: () => robotArmFetch<ActiveSession>('/sessions/active'),
		stop: () => robotArmFetch<{ stopped_run_id: string | null }>('/sessions/stop', { method: 'POST' }),
		startTeleop: (
			body: { rate_hz?: number; duration_s?: number; triggered_by?: TriggeredBy } & ProvenanceFields
		) => robotArmFetch<SessionStarted>('/teleop/start', { method: 'POST', body }),
		startRecord: (
			body: {
				name: string;
				rate_hz?: number;
				duration_s?: number;
				triggered_by?: TriggeredBy;
			} & ProvenanceFields
		) => robotArmFetch<SessionStarted>('/record/start', { method: 'POST', body }),
		startReplay: (
			body: {
				source: string;
				loops?: number;
				triggered_by?: TriggeredBy;
				enforce_preflight?: boolean;
				preflight_tolerance_steps?: number;
			} & ProvenanceFields
		) => robotArmFetch<SessionStarted>('/replay/start', { method: 'POST', body }),
		listServos: () => robotArmFetch<ServoState[]>('/servos'),
		// sysfs + vcgencmd only; touches no bus. 404 until install_thermal_router.py has run on the Pi.
		/**
		 * listServos with one retry on a 5xx after a short pause. The Pi's
		 * one-shot routes used to open the serial port concurrently (two GET
		 * /servos in the same instant → pyserial "multiple access on port" → 500,
		 * seen 2026-10-22 while capturing a pose reference during the editor's
		 * poll). The Pi now serialises them (bus_lock.py); this covers a Pi
		 * without that installed and any other one-off bus hiccup.
		 */
		listServosRetry: async (): Promise<ServoState[]> => {
			try {
				return await client.listServos();
			} catch (err) {
				if (!/robot-arm 5\d\d/.test((err as Error).message ?? '')) throw err;
				await new Promise((r) => setTimeout(r, 400));
				return client.listServos();
			}
		},
		getThermal: (opts: { timeoutMs?: number } = {}) => robotArmFetch<ArmThermal>('/health/thermal', { timeoutMs: opts.timeoutMs ?? 3000 }),
		/**
		 * Torque back on WITHOUT a jump (ARM-06): the Pi writes goal = present on
		 * every servo, then enables torque — the driver's pause(). Used after the
		 * operator posed the arm by hand with torque off; a bare setTorque(true)
		 * would drive every servo back to its last goal. Route from
		 * services/robot-arm/src/server/hold.py (scripts/install_hold_router.py).
		 */
		holdServos: () =>
			robotArmFetch<{ held: boolean; positions: Record<string, number> }>('/servos/hold', { method: 'POST', timeoutMs: 8000 }),
		setTorque: (enable: boolean) =>
			robotArmFetch<{ enabled: boolean }>('/torque', { method: 'POST', body: { enable } }),
		jogJoint: (sid: number, delta_steps: number, speed?: number) =>
			robotArmFetch<{ id: number; goal: number }>(`/servos/${sid}/jog`, {
				method: 'POST',
				body: { delta_steps, ...(speed !== undefined ? { speed } : {}) }
			}),
		/**
		 * Set one servo's goal to an ABSOLUTE position (Animate's live sliders).
		 * Unlike jogJoint (goal = wherever the servo is right now + delta) the
		 * result does not depend on where the arm happened to be, so the same
		 * value always sends the servo to the same place. Normally no speed is
		 * sent: the Goal_Speed register persists on the servo and would slow later
		 * replays. The one caller that passes `speed` is Return Home putting full
		 * speed (0) back after its capped jogs — re-sending the servo's own goal,
		 * so nothing moves. 409 when that servo's torque is off.
		 */
		moveJoint: (sid: number, position: number, speed?: number) =>
			robotArmFetch<{ id: number; goal: number }>(`/servos/${sid}/move`, {
				method: 'POST',
				body: { position: Math.round(position), ...(speed !== undefined ? { speed } : {}) }
			}),
		listRecordings: () => robotArmFetch<{ recordings: RecordingMeta[] }>('/recordings'),
		// Recording trash (recordings_admin.py on the Pi). BIMS exports a recording
		// to R2 before deleting it, and restores from R2 on recover. Bodies carry the
		// whole JSONL, so these get more room than the 5s default.
		// The live Pi lists recordings by file name ("x.jsonl"); its trash router
		// wants the bare stem, so every wrapper strips the extension.
		exportRecording: (name: string) =>
			robotArmFetch<RecordingExport>(`/recordings/${encodeURIComponent(recordingStem(name))}/export`, {
				timeoutMs: 20000
			}),
		deleteRecording: (name: string) =>
			robotArmFetch<{ deleted: string }>(`/recordings/${encodeURIComponent(recordingStem(name))}`, {
				method: 'DELETE',
				timeoutMs: 10000
			}),
		// `replace: true` (recordings_admin.py 2026-11-05) overwrites in one call and answers with the
		// replay path; an older Pi ignores the flag and answers 409 "already exists" for an existing file.
		restoreRecording: (body: RecordingExport & { replace?: boolean }) =>
			robotArmFetch<{ restored: string; replaced?: boolean; path?: string }>('/recordings/restore', {
				method: 'POST',
				body: { ...body, name: recordingStem(body.name) },
				timeoutMs: 20000
			}),
		health: () => robotArmFetch<{ status: string; service: string; version: string }>('/health'),

		// Connection health for the ARM-01 panel. Enumerating serial ports is
		// slower than a bare /health, so give it more room than the 5s default
		// without going all the way to the 15s used for calibration.
		// Default 8s suits a page load that exists to diagnose the arm. The ARM-02
		// layout load overrides it to 3s: it renders on all four tabs, so it must
		// never be the thing that stalls a page. Safe to call often — the Pi only
		// checks port *presence* against comports(), it never opens the bus, so
		// this cannot contend with the calibrate load's servo traffic.
		preflight: (opts: { timeoutMs?: number } = {}) =>
			robotArmFetch<ArmPreflight>('/health/preflight', { timeoutMs: opts.timeoutMs ?? 8000 }),

		// Solenoid GPIO on the arm Pi (cartridge chute). The Pi owns the pins and
		// serializes pulses; a 409 means a pulse is already in progress. The budget
		// covers the longest allowed pulse (2 s) with headroom.
		pulseGpio: (body: { pin: number; ms: number }) =>
			robotArmFetch<GpioPulseResult>('/gpio/pulse', { method: 'POST', body, timeoutMs: 6000 }),
		gpioStatus: () => robotArmFetch<GpioStatus>('/gpio/status'),

		// Conveyor belt (BCM 22). The Pi schedules the pulse and returns at once, so
		// pulses longer than the 30 s adapter budget still work; poll status.
		conveyorStatus: () => robotArmFetch<ConveyorStatus>('/conveyor/status', { timeoutMs: 4000 }),
		conveyorPulse: (body: { ms: number; delay_ms: number }) =>
			robotArmFetch<ConveyorStatus>('/conveyor/pulse', { method: 'POST', body, timeoutMs: 6000 }),
		conveyorStop: () =>
			robotArmFetch<ConveyorStatus>('/conveyor/stop', { method: 'POST', timeoutMs: 6000 }),
		conveyorForceOff: () =>
			robotArmFetch<ConveyorStatus>('/conveyor/off', { method: 'POST', timeoutMs: 6000 }),

		// Fire steps without the arm (services/robot-arm fires.py): a fires-only move set
		// plays here, not through the replay, so it works with the arm's power off.
		firesPlay: (body: { fires: { t: number; pin: number; ms: number; solenoid?: string; scan?: boolean; scan_delay_ms?: number }[]; title?: string }) =>
			robotArmFetch<{ run_id: string; duration_s: number; fires: number }>('/fires/play', { method: 'POST', body, timeoutMs: 6000 }),
		firesStatus: () => robotArmFetch<{ active: string | null }>('/fires/status', { timeoutMs: 4000 }),
		firesStop: () => robotArmFetch<{ stopped_run_id: string | null }>('/fires/stop', { method: 'POST', timeoutMs: 6000 }),

		// Live budget is 10s, not 15s: the calibrate load awaits getActive (5s),
		// then this, then getJointMap sequentially — the serial bus is
		// single-owner so they cannot be parallelised. 5+10+10=25s has to stay
		// under the adapter's maxDuration of 30 in svelte.config.js, or Vercel
		// kills the invocation with a bare 504 and the live_error banner these
		// wrappers exist to render never gets a chance to.
		getCalibration: (opts: { live?: boolean } = {}) =>
			robotArmFetch<CalibrationStatus>(
				`/calibrate/sync${opts.live ? '?live=true' : ''}`,
				{ timeoutMs: opts.live ? 10000 : 5000 }
			),
		captureCalibration: (body: { triggered_by?: TriggeredBy } = {}) =>
			robotArmFetch<SyncZeroRecord>('/calibrate/sync', {
				method: 'POST',
				body,
				timeoutMs: 15000
			}),
		clearCalibration: () =>
			robotArmFetch<{ removed: boolean }>('/calibrate/sync', {
				method: 'DELETE',
				timeoutMs: 5000
			}),

		// --- multi-pose joint map ---

		// 10s live, for the shared-deadline reason documented on getCalibration.
		getJointMap: (opts: { live?: boolean } = {}) =>
			robotArmFetch<JointMapStatus>(`/calibrate/map${opts.live ? '?live=true' : ''}`, {
				timeoutMs: opts.live ? 10000 : 5000
			}),

		// Capture opens both buses and briefly holds follower torque before
		// reading, so it needs the same 15s allowance as a sync-zero capture.
		capturePose: (body: { triggered_by?: TriggeredBy } = {}) =>
			robotArmFetch<JointMapRecord>('/calibrate/map/poses', {
				method: 'POST',
				body,
				timeoutMs: 15000
			}),

		// Delete and clear only touch disk (they refit from saved poses), so the
		// default timeout is plenty.
		deletePose: (index: number) =>
			robotArmFetch<JointMapRecord>(`/calibrate/map/poses/${index}`, {
				method: 'DELETE',
				timeoutMs: 5000
			}),
		clearJointMap: () =>
			robotArmFetch<{ removed: boolean }>('/calibrate/map', {
				method: 'DELETE',
				timeoutMs: 5000
			}),

		// --- Cameras (ARM-02) -------------------------------------------------
		//
		// listCameras is safe to call from a layout load on every arm page view:
		// cameras.py:408-411 documents that status "deliberately does *not* start
		// workers — polling status should never power on a camera as a side
		// effect". It also touches no serial bus, so it cannot contend with the
		// calibrate load's 25s of servo traffic (see the getCalibration note).
		//
		// Short timeout on purpose: this runs in a layout load that renders on
		// all four arm tabs, so it must never be the thing that stalls a page.
		// app.py:857-860 returns an *envelope* — `{"cameras": [...]}` — not a bare
		// array. Unwrap it here so callers get the array their types promise: the
		// generic on robotArmFetch is an unchecked cast, so getting this wrong is
		// invisible to `npm run check` and only shows up as a render-time
		// "cameras.find is not a function" 500.
		listCameras: async (): Promise<CameraStatus[]> => {
			const body = await robotArmFetch<{ cameras?: CameraStatus[] }>('/cameras', {
				timeoutMs: 3000
			});
			return Array.isArray(body?.cameras) ? body.cameras : [];
		},

		// One JPEG, whatever the worker's latest frame is. The Pi answers from a
		// slot rather than waiting on the camera, so this returns fast or not at
		// all; 4s is generous and keeps a wedged camera from pinning the function.
		getCameraSnapshot: (name: string) =>
			robotArmFetchBytes(`/cameras/${encodeURIComponent(name)}/snapshot.jpg`, {
				timeoutMs: 4000
			}),

		/**
		 * Every AprilTag 36h11 tag in the camera's current frame (ARM-05), with its
		 * pose in mm where the tag's size is given, the D415 depth at its centre
		 * when depth.py is installed, and optionally the JPEG it was found in.
		 *
		 * The route comes from services/robot-arm/src/server/apriltags.py, installed
		 * onto the live Pi by scripts/install_apriltag_router.py. A Pi without it
		 * answers FastAPI's bare 404 "Not Found"; that comes back as
		 * `available: false` with a reason saying what to install. The Pi itself
		 * also answers `available: false` (never an HTTP error) when it has no
		 * frame or no OpenCV aruco.
		 */
		detectAprilTags: async (name: string, req: AprilTagDetectRequest): Promise<AprilTagDetectResponse> => {
			try {
				return await robotArmFetch<AprilTagDetectResponse>(`/cameras/${encodeURIComponent(name)}/apriltags/detect`, {
					method: 'POST',
					body: req,
					timeoutMs: 8000
				});
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				if (/^robot-arm 404: Not Found/.test(msg)) {
					return {
						available: false,
						tags: [],
						reason: 'The Pi has no AprilTag route installed yet (services/robot-arm/scripts/install_apriltag_router.py).'
					};
				}
				throw err;
			}
		},

		/**
		 * Exchange the API key for a short-lived, camera-only token the browser
		 * can put in a stream URL (ARM-02 mode B).
		 *
		 * The snapshot proxy above exists because the browser cannot authenticate
		 * to the Pi. This is the other half of that story: for viewers who *can*
		 * reach the Pi directly, one token turns the feed into a real MJPEG stream
		 * instead of a sequence of stills, at ~1 round trip instead of ~1 per frame.
		 *
		 * The API key still never leaves the server — only this token does, and it
		 * reads pixels, cannot move the arm, and expires in minutes (app.py's auth
		 * note covers the reasoning). Callers must treat the result as a credential:
		 * never log it, never cache it.
		 */
		mintStreamToken: () =>
			robotArmFetch<{ stream_token?: string; stream_token_expires_in_s?: number }>(
				'/cameras/auth',
				{ method: 'POST', timeoutMs: 4000 }
			),

		// --- Camera controls + depth stream mode (2026-10-23) -------------------
		//
		// camera_controls.py and the depth.py config routes are installed by
		// scripts/install_vision_quality.py. A Pi without them answers 404, which
		// the BIMS routes turn into `installed: false` rather than an error.
		getCameraControls: (name: string) =>
			robotArmFetch<CameraControlsResponse>(`/cameras/${encodeURIComponent(name)}/controls`, { timeoutMs: 6000 }),
		setCameraControls: (name: string, set: Record<string, number>, persist = true) =>
			robotArmFetch<CameraControlsResponse>(`/cameras/${encodeURIComponent(name)}/controls`, {
				method: 'POST',
				body: { set, persist },
				timeoutMs: 8000
			}),
		resetCameraControls: (name: string, persist = true) =>
			robotArmFetch<CameraControlsResponse>(`/cameras/${encodeURIComponent(name)}/controls/reset`, {
				method: 'POST',
				body: { persist },
				timeoutMs: 8000
			}),
		getDepthConfig: () => robotArmFetch<DepthConfig>('/depth/config', { timeoutMs: 4000 }),
		setDepthConfig: (body: { mode?: '480p' | '720p'; fps?: number; persist?: boolean }) =>
			robotArmFetch<DepthConfig>('/depth/config', { method: 'POST', body, timeoutMs: 8000 })
	};
	return client;
}

export type ArmClient = ReturnType<typeof buildArmClient>;

/**
 * The client for one Robot Arm Set; null gives today's env behaviour. Every
 * client of the same set shares that set's caches (tunnel URL, last good
 * route, move sequence), so building one per request is cheap.
 */
export function armClient(set: RobotArmSetLike | null): ArmClient {
	return buildArmClient(async () => armTarget(set), () => armTarget(set));
}

/**
 * The client every caller uses today: armClient(Set 1). Set 1 is looked up
 * on each call (getRobotArmSet caches it for 5 min). With no set row, or when
 * the lookup fails, it is today's behaviour: ROBOT_ARM_BASE_URL, the 'tunnel'
 * row and ROBOT_ARM_API_KEY, so production works before the seed runs.
 */
export const robotArm: ArmClient = buildArmClient(async () => armTarget(await getRobotArmSet()), () => armTarget(null));

/** The client for `set`; left out = robotArm (the default Set, with today's env fallback). */
export function armClientFor(set?: RobotArmSetLike | null): ArmClient {
	return set === undefined ? robotArm : armClient(set);
}

/** robotArm.fetch: a JSON call to Set 1's Pi, with the Movement Log around moves. */
export function robotArmFetch<T>(path: string, opts: FetchOptions = {}): Promise<T> {
	return robotArm.fetch<T>(path, opts);
}

/** robotArm.fetchRaw: status, headers and body passed through as-is (the OT-2 proxy). */
export function robotArmFetchRaw(path: string, opts: FetchOptions = {}): Promise<ArmRawResponse> {
	return robotArm.fetchRaw(path, opts);
}

/** robotArm.fetchBytes: raw bytes (camera JPEGs). */
export function robotArmFetchBytes(path: string, opts: { timeoutMs?: number } = {}): Promise<{ bytes: ArrayBuffer; contentType: string }> {
	return robotArm.fetchBytes(path, opts);
}

export function readServosTimed(): Promise<TimedReading> {
	return robotArm.readServosTimed();
}

/**
 * The servos' own registers (GET /servos/state, 2026-11-10): goal register, current, error flags, gains.
 * Null when the Pi lacks the route (404), the bus is busy, or the read fails — never throws.
 */
export function readServoRegisters(): Promise<{ raw: unknown; error: string | null }> {
	return robotArm.readServoRegisters();
}

/**
 * Fast samples of the servos taken on the Pi (GET /servos/trace, 2026-11-11): positions and load
 * at up to `hz` for `ms`, stopping early if a play is waiting. Never throws.
 */
export function readServoTrace(ms: number, hz: number): Promise<{ raw: unknown; error: string | null }> {
	return robotArm.readServoTrace(ms, hz);
}

/** One play's in-play samples from the Pi (GET /replay/measured/{runId}, 2026-11-11). Never throws. */
export function readReplayMeasured(runId: string): Promise<{ raw: unknown; error: string | null }> {
	return robotArm.readReplayMeasured(runId);
}

/** The route the last successful request to Set 1's Pi used, for display/logs. */
export function currentArmRoute(): string | null {
	return robotArm.currentRoute();
}


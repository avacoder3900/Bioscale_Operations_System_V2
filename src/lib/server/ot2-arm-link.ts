/**
 * BIMS → OT-2 through the arm Pi's cable link (2026-11-06).
 *
 * The arm Pi and the OT-2 share a USB-B cable (a USB Ethernet link, ~2 ms).
 * The Pi's /ot2/* routes (services/robot-arm/src/server/ot2_link.py) forward
 * requests to the robot's HTTP API over it. That turns a hop of 0.8-3 s
 * through the robot's Mongo command queue into one HTTPS call to the Pi.
 *
 * Every helper here returns null (or falls back to the queue) when the link
 * cannot be used: the Setup switch is off, the Pi is unreachable, no path to
 * the robot is up, or the robot on the cable is not the robot asked for. The
 * queue line stays exactly as it was, so a run never depends on the cable.
 *
 * Each hop through the Pi that matters (every non-GET, every long-poll,
 * every failure) is a Movement Log row with device 'link', so the timing of
 * the handshake is visible beside the arm's and the OT-2's.
 */
import { connectDB } from './db/connection';
import { ArmWaxFillSettings } from './db/models';
import { writeArmMoveRow } from './robot-arm-move-log';
import { setForRobot, setKeys, setStamp, type RobotArmSetLike } from './robot-arm-set';
import { afterResponse, armClientFor, type ArmClient } from './robot-arm-client';

export type ArmLinkMethod = 'GET' | 'POST' | 'DELETE' | 'PATCH' | 'PUT';

export interface ArmLinkPath {
	addr: string | null;
	up: boolean;
	rtt_ms: number | null;
	error: string | null;
	iface?: string;
	carrier?: boolean;
}

export interface ArmLinkStatus {
	active: 'cable' | 'lan' | null;
	cable: ArmLinkPath;
	lan: ArmLinkPath;
	robot: { name: string | null; serial: string | null };
	/** The Pi's own addresses: what the protocol must call. */
	self: { cable: string | null; lan: string | null };
	port: number;
	/** The OT-2's bridge daemon (1.7.0, ARM_PI_URLS) saying hello over the cable: the barcode can come this way. */
}

export interface ArmLinkView {
	/** The link is usable for the Set's robot right now. */
	usable: boolean;
	/** Why not, in one line; null when usable. */
	reason: string | null;
	/** Setup's switch. */
	enabled: boolean;
	status: ArmLinkStatus | null;
	checkedAt: string;
	/** The robot asked about (its name), so the Run tab's chip can re-check the link live. */
	robotName?: string | null;
}

const CACHE_MS = 20_000;
const DOWN_MS = 20_000;
type LinkCache = { at: number; status: ArmLinkStatus | null; error: string | null };
/** One cached link status per arm Pi (Robot Arm Sets, 2026-12-10): keyed by the Set's _id, 'default' for the default Set. */
const caches = new Map<string, LinkCache>();
const cacheKey = (set?: RobotArmSetLike | null) => (set ? set._id : 'default');

/**
 * The Set a robot's link goes through: the Set whose Opentron it is. A robot
 * in no Set keeps today's path (the default Set's Pi and the 'default' Setup).
 */
export async function linkSetFor(robotId: unknown): Promise<RobotArmSetLike | undefined> {
	return (await setForRobot(robotId ? String(robotId) : null)) ?? undefined;
}

/** GET /ot2/link on the Set's Pi (left out: the default Set), cached 20 s per Pi (a failure is cached as down for 20 s too). */
export async function armLinkStatus(opts: { fresh?: boolean } = {}, set?: RobotArmSetLike | null): Promise<{ status: ArmLinkStatus | null; error: string | null }> {
	const key = cacheKey(set);
	const hit = caches.get(key);
	if (!opts.fresh && hit && Date.now() - hit.at < CACHE_MS) return { status: hit.status, error: hit.error };
	let next: LinkCache;
	try {
		const r = await armClientFor(set).fetchRaw('/ot2/link', { timeoutMs: 4000 });
		if (!r.ok) throw new Error(r.status === 404 ? 'the Pi has no /ot2/link route (install_ot2_link_router.py)' : `robot-arm ${r.status}`);
		const status = JSON.parse(r.text) as ArmLinkStatus;
		next = { at: Date.now(), status, error: null };
	} catch (e) {
		next = { at: Date.now(), status: null, error: e instanceof Error ? e.message : String(e) };
	}
	caches.set(key, next);
	return { status: next.status, error: next.error };
}

/** The B07 in "Robot 3 B07" and in "OT2CEP20200217B07". */
export function robotSlot(name: unknown): string | null {
	const m = /([A-Z]\d{2})\s*$/.exec(String(name ?? '').trim());
	return m ? m[1] : null;
}

export function markLinkDown(reason: string, set?: RobotArmSetLike | null): void {
	caches.set(cacheKey(set), { at: Date.now() - CACHE_MS + DOWN_MS, status: null, error: reason });
}

/** Usable or not for a robot named robotName, from one /ot2/link read. No database: the live chip calls it every few seconds. */
export function judgeLink(status: ArmLinkStatus | null, error: string | null, robotName: string | null | undefined): { usable: boolean; reason: string | null } {
	if (!status) return { usable: false, reason: `Arm Pi: ${error ?? 'unreachable'}` };
	if (!status.active) return { usable: false, reason: `No path to the OT-2 from the Pi (cable: ${status.cable.error ?? 'down'}; LAN: ${status.lan.error ?? 'down'})` };
	const want = robotSlot(robotName);
	const got = robotSlot(status.robot.name);
	if (want && got && want !== got) return { usable: false, reason: `The Pi's cable reaches ${status.robot.name}, not ${robotName}` };
	return { usable: true, reason: null };
}

/** Is the cable link usable for this robot? The Setup switch, the Pi, a path up, and the right robot on it. */
export async function armLinkFor(robot: { _id?: unknown; name?: string } | null | undefined, opts: { fresh?: boolean } = {}): Promise<ArmLinkView> {
	const checkedAt = new Date().toISOString();
	await connectDB();
	const set = await linkSetFor(robot?._id);
	// The Setup of the robot's Set ('default' for Set 1 and for a robot in no Set).
	const settings = (await ArmWaxFillSettings.findById(setKeys(set ?? null).settingsId).select('useArmLink robotId').lean()) as { useArmLink?: boolean; robotId?: string } | null;
	const enabled = settings?.useArmLink !== false;
	const robotName = robot?.name ?? null;
	const out = (usable: boolean, reason: string | null, status: ArmLinkStatus | null): ArmLinkView => ({ usable, reason, enabled, status, checkedAt, robotName });
	if (!enabled) return out(false, 'Cable link off in Setup', null);
	if (!robot) return out(false, 'No robot', null);
	const { status, error } = await armLinkStatus(opts, set);
	const v = judgeLink(status, error, robotName);
	return out(v.usable, v.reason, status);
}

// ── Movement Log rows ────────────────────────────────────────────────────

/** The robot server's own logs, read after an OT-2 5xx (2026-11-20). */
const ROBOT_LOGS = ['server.log', 'api.log'] as const;
const ROBOT_LOG_RECORDS = 40;
const ROBOT_LOG_CHARS = 6000;

/**
 * An OT-2 answered 5xx (2026-11-18/19: a 500 ExceptionGroup on POST /maintenance_runs,
 * "robot server is restarting"): BIMS saw only the status. The last lines of the
 * robot server's own logs (GET /logs/<name> on :31950, through the same Pi link)
 * are written after the response, so the caller never waits. Never throws.
 *
 * robot_arm_moves is immutable, so the logs are their own row (kind
 * ot2_robot_logs, 2026-12-10) linked to the hop by moveId, the way reading rows
 * link to their move; detail.robotLogs keeps the shape the hop row was meant to
 * carry. (Until 2026-12-10 this was an update of the hop row, which the
 * immutable middleware refused and the catch hid.)
 */
export async function attachRobotLogs(hop: { _id: string; path: string; robot: { _id?: unknown; name?: unknown } | null }): Promise<void> {
	const startedAt = Date.now();
	const logs: Record<string, string> = {};
	let read = 0;
	const arm: ArmClient = armClientFor(await linkSetFor(hop.robot?._id));
	for (const name of ROBOT_LOGS) {
		try {
			const r = await arm.fetchRaw(`/ot2/api/logs/${name}?format=text&records=${ROBOT_LOG_RECORDS}&timeout_s=8`, { timeoutMs: 11_000 });
			if (r.ok) read++;
			logs[name] = r.ok ? r.text.slice(-ROBOT_LOG_CHARS) : `not read: HTTP ${r.status} ${r.text.slice(0, 160)}`;
		} catch (e) {
			logs[name] = `not read: ${e instanceof Error ? e.message : String(e)}`.slice(0, 200);
		}
	}
	try {
		const robotId = hop.robot?._id ? String(hop.robot._id) : null;
		await writeArmMoveRow({
			...(await setStamp(robotId)),
			device: 'link',
			at: new Date(),
			kind: 'ot2_robot_logs',
			what: hop.path,
			line: `OT-2 Server Logs  ${read} Of ${ROBOT_LOGS.length} Read`,
			ok: read === ROBOT_LOGS.length,
			error: read === ROBOT_LOGS.length ? null : 'Some robot logs not read',
			durationMs: Date.now() - startedAt,
			from: 'Run',
			movedBy: null,
			robot: hop.robot ? { _id: String(hop.robot._id ?? ''), name: String(hop.robot.name ?? '') } : undefined,
			moveId: hop._id,
			detail: { robotLogs: logs, robotLogsAt: new Date() }
		});
	} catch (err) {
		console.warn('[ot2-arm-link] robot logs row failed:', err instanceof Error ? err.message : err);
	}
}

async function logHop(o: { method: string; path: string; status: number | null; link: string | null; ms: number; robotMs: number | null; error: string | null; robot: any }): Promise<void> {
	if (process.env.VITEST) return;
	try {
		await connectDB();
		const via = o.link ? `via ${o.link}` : 'via queue';
		const robotPart = o.robotMs != null ? ` (robot ${o.robotMs.toFixed(0)} ms)` : '';
		const row = await writeArmMoveRow({
			...(await setStamp(o.robot?._id ? String(o.robot._id) : null)),
			device: 'link',
			at: new Date(Date.now() - o.ms),
			endAt: new Date(),
			durationMs: Math.round(o.ms),
			kind: 'ot2_call',
			what: o.path,
			line: `${o.method} ${o.path.split('?')[0]}  ${o.status ?? 'failed'}  ${via}${robotPart}`.slice(0, 500),
			ok: o.error == null && o.status != null && o.status < 500,
			error: o.error,
			from: 'Run',
			movedBy: null,
			robot: o.robot ? { _id: String(o.robot._id ?? ''), name: String(o.robot.name ?? '') } : undefined
		});
		// The robot's own 5xx (it answered through the link): what its server logged.
		if (o.link && o.status != null && o.status >= 500 && !o.path.startsWith('/logs/')) afterResponse(attachRobotLogs({ _id: String(row._id), path: o.path, robot: o.robot ?? null }));
	} catch (err) {
		console.warn('[ot2-arm-link] log row failed:', err instanceof Error ? err.message : err);
	}
}

// ── requests through the Pi ──────────────────────────────────────────────

function asResponse(r: { status: number; text: string; headers: Headers }): Response {
	return new Response(r.text, { status: r.status, headers: { 'content-type': r.headers.get('content-type') ?? 'application/json' } });
}

/**
 * One robot request through the Pi. Null when the link is not usable (the
 * caller then uses the queue); throws only when the Pi accepted the call and
 * the robot's own answer is a transport failure (status 502/503 from the Pi).
 */
export async function ot2ViaArm(
	robot: any,
	method: ArmLinkMethod,
	path: string,
	body?: unknown,
	opts: { timeoutMs?: number; log?: boolean; rawBody?: Uint8Array; contentType?: string } = {}
): Promise<Response | null> {
	const link = await armLinkFor(robot);
	if (!link.usable) return null;
	const set = await linkSetFor(robot?._id);
	const timeoutMs = opts.timeoutMs ?? 12_000;
	const sep = path.includes('?') ? '&' : '?';
	// The Pi accepts timeout_s up to 60 (2026-11-06: Home Gantry asked for 80 and got a 422 from the Pi, so the home never ran).
	const timeoutS = Math.min(60, Math.max(1, Math.round(timeoutMs / 1000)));
	const t0 = Date.now();
	let r;
	try {
		r = await armClientFor(set).fetchRaw(`/ot2/api${path}${sep}timeout_s=${timeoutS}`, { method, body, rawBody: opts.rawBody, contentType: opts.contentType, timeoutMs: timeoutS * 1000 + 3000 });
	} catch (e) {
		const why = e instanceof Error ? e.message : String(e);
		markLinkDown(`arm Pi call failed: ${why}`, set);
		await logHop({ method, path, status: null, link: null, ms: Date.now() - t0, robotMs: null, error: `Pi unreachable, queue used: ${why}`.slice(0, 300), robot });
		return null;
	}
	const ms = Date.now() - t0;
	const via = r.headers.get('x-ot2-link');
	const robotMs = Number(r.headers.get('x-ot2-ms'));
	// An answer WITHOUT a link header is the Pi's own, never the robot's: it could not reach the robot
	// (502/503) or refused the request itself (422, 401, 404). The queue may still get through.
	if (!via) {
		let detail = r.text.slice(0, 200);
		try {
			detail = String(JSON.parse(r.text)?.detail ?? detail);
		} catch {
			/* keep the text */
		}
		if (r.status === 502 || r.status === 503) markLinkDown(`the Pi cannot reach the OT-2: ${detail}`, set);
		await logHop({ method, path, status: r.status, link: null, ms, robotMs: null, error: `Pi refused (${r.status}), queue used: ${detail}`.slice(0, 300), robot });
		return null;
	}
	if (opts.log !== false && (method !== 'GET' || r.status >= 500)) {
		await logHop({ method, path, status: r.status, link: via, ms, robotMs: Number.isFinite(robotMs) ? robotMs : null, error: r.ok ? null : r.text.slice(0, 200), robot });
	}
	return asResponse(r);
}

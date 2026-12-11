/**
 * Is the floor server alive? (2026-12-11, the fallback for floor-only robot control.)
 *
 * A Set with robotControl 'floor' refuses moves off the floor ONLY while the floor
 * is alive, so robot control still works from other computers and the normal Vercel
 * BIMS when the lab Mac is down.
 *
 * The floor side: every FLOOR_HEARTBEAT_MS (30 s) the floor server sends the signed
 * Floor Write API call motion.floorHeartbeat; the cloud stores one floor_liveness
 * row per 30 s slot (insert only, an hour's TTL).
 *
 * Everywhere else: the newest floor_liveness row decides. Under FLOOR_ALIVE_MS (90 s)
 * old: alive, moves are refused. Older, none, or the read fails: silent, moves are
 * allowed as before, and one line is logged per silent spell. The answer is cached
 * for LIVENESS_CACHE_MS per instance, so a burst of jogs reads Atlas once.
 *
 * Every Floor Write API call needs a live user session (handle.ts step 8), and a
 * heartbeat has no user of its own: the sender signs with the newest session kept on
 * the floor (floor_sessions, someone who logged in there). With none kept, no
 * heartbeat is sent, the floor reads as silent, and control works from anywhere.
 */
import { FLOOR_ALIVE_MS, FLOOR_HEARTBEAT_MS } from './motion-limits';
import { floorRuntimeModule } from './runtime-ref';

/** How long one liveness answer is reused on this instance. */
export const LIVENESS_CACHE_MS = 10_000;

/** The newest heartbeat time the cloud has (ms), or null for none. */
export type LastSeenReader = () => Promise<number | null>;

async function readNewestFromAtlas(): Promise<number | null> {
	const [{ connectDB }, { FloorLiveness }] = await Promise.all([import('../db/connection'), import('../db/models/floor-liveness')]);
	await connectDB();
	const row = (await FloorLiveness.findOne({}, { at: 1 }).sort({ at: -1 }).lean()) as { at?: Date | string } | null;
	const t = row?.at ? new Date(row.at).getTime() : NaN;
	return Number.isFinite(t) ? t : null;
}

let reader: LastSeenReader = readNewestFromAtlas;
let cache: { readAt: number; seen: number | null } | null = null;
let inflight: Promise<number | null> | null = null;
let loggedSilentFor: number | null | undefined;

/** Tests only: replace the Atlas read (null restores it) and forget the cached answer. */
export function _setLastSeenReader(r: LastSeenReader | null): void {
	reader = r ?? readNewestFromAtlas;
	cache = null;
	inflight = null;
	loggedSilentFor = undefined;
}

async function lastSeen(now: number): Promise<number | null> {
	if (cache && now - cache.readAt < LIVENESS_CACHE_MS) return cache.seen;
	inflight ??= reader().finally(() => (inflight = null));
	const seen = await inflight;
	cache = { readAt: now, seen };
	return seen;
}

/**
 * True while the floor's newest heartbeat is under FLOOR_ALIVE_MS old. A failed read
 * counts as silent: the fallback is that control works, never that it is lost.
 */
export async function floorAlive(now = Date.now()): Promise<boolean> {
	let seen: number | null;
	try {
		seen = await lastSeen(now);
	} catch (e) {
		console.warn('[robot-control] floor heartbeat not readable, control allowed:', e instanceof Error ? e.message : e);
		return false;
	}
	const alive = seen !== null && now - seen <= FLOOR_ALIVE_MS;
	if (alive) loggedSilentFor = undefined;
	return alive;
}

/** One line per silent spell, when a move goes through only because the floor is silent. */
export function logSilentFloorOnce(): void {
	const seen = cache?.seen ?? null;
	if (loggedSilentFor === seen) return;
	loggedSilentFor = seen;
	console.warn(`[robot-control] Robot Control Is On The Floor but the floor is silent (last heartbeat ${seen ? new Date(seen).toISOString() : 'never'}): control allowed here`);
}

// ── the floor side: the heartbeat sender ───────────────────────────────────

export interface HeartbeatActor {
	sessionId: string;
	userId: string;
	username: string;
}

export interface HeartbeatDeps {
	/** The newest live session kept on the floor, or null. */
	actor: () => Promise<HeartbeatActor | null>;
	send: (actor: HeartbeatActor, at: Date) => Promise<{ ok: boolean; error?: string }>;
	log?: (line: string) => void;
}

/** One heartbeat. Never throws; logs a line only when the outcome changes. */
export function heartbeatTicker(deps: HeartbeatDeps): () => Promise<'sent' | 'no-session' | 'failed'> {
	const log = deps.log ?? ((l: string) => console.warn(l));
	let last: string | null = null;
	const note = (state: string, line: string) => {
		if (state !== last) log(line);
		last = state;
	};
	return async () => {
		try {
			const actor = await deps.actor();
			if (!actor) {
				note('no-session', '[floor heartbeat] not sent: no session kept on the floor (control works from anywhere until someone logs in here)');
				return 'no-session';
			}
			const r = await deps.send(actor, new Date());
			if (r.ok) {
				note('sent', '[floor heartbeat] sending');
				return 'sent';
			}
			note(`failed:${r.error ?? ''}`, `[floor heartbeat] refused: ${(r.error ?? 'No Answer').slice(0, 120)}`);
			return 'failed';
		} catch (e) {
			note('failed:throw', `[floor heartbeat] failed: ${e instanceof Error ? e.message : String(e)}`);
			return 'failed';
		}
	};
}

const KEY = Symbol.for('bims.floorHeartbeat');
type Holder = { [KEY]?: ReturnType<typeof setInterval> };

/** The floor's live deps: the newest kept floor session, and floorApi. */
async function liveDeps(): Promise<HeartbeatDeps> {
	const [{ floorRuntime }, { writable }, { SESSIONS }, { floorApi }] = await Promise.all([
		floorRuntimeModule(),
		import('./db'),
		import('./sessions'),
		import('./api-client')
	]);
	return {
		actor: async () => {
			const db = floorRuntime()?.local();
			if (!db) return null;
			const row = await writable(db, SESSIONS).findOne({ expiresAt: { $gt: new Date() }, 'user.isActive': { $ne: false } }, { sort: { keptAt: -1 } });
			if (!row?.user?._id) return null;
			return { sessionId: String(row._id), userId: String(row.user._id), username: String(row.user.username ?? row.user._id) };
		},
		send: async (actor, at) => {
			const r = await floorApi('motion.floorHeartbeat', { data: { at: at.toISOString() } }, { actor });
			return r.ok ? { ok: true } : { ok: false, error: r.error };
		}
	};
}

/** hooks.server.ts init on the floor: a heartbeat now and every FLOOR_HEARTBEAT_MS. Idempotent across hot reloads. */
export function startFloorHeartbeat(): void {
	const g = globalThis as Holder;
	if (g[KEY]) clearInterval(g[KEY]);
	let tick: (() => Promise<unknown>) | null = null;
	const run = async () => {
		tick ??= heartbeatTicker(await liveDeps());
		await tick();
	};
	g[KEY] = setInterval(() => void run(), FLOOR_HEARTBEAT_MS);
	g[KEY].unref?.();
	void run();
}

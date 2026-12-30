/**
 * Failed sign-in counters (PRD 02 R1–R2, D6): 5 per username and 20 per address in
 * a fixed 15-minute window; at the limit, sign-in is refused for the rest of the
 * window without checking the password.
 *
 * Unlike bims-api/rate-limit.ts this limiter FAILS CLOSED: a counter that cannot be
 * read or written throws, and the caller answers 503.
 */
import { connectDB, AuthAttempt } from '$lib/server/db';

export const ATTEMPT_WINDOW_MS = 15 * 60_000;
export const USERNAME_LIMIT = 5;
export const IP_LIMIT = 20;
const MAX_IPS_KEPT = 50;

export interface AttemptStore {
	/** Current counts for these row ids (expired or missing rows count 0). */
	read(ids: string[], now: number): Promise<Record<string, { count: number; ips: string[] }>>;
	/** Add one to a row and return its new state. `ip` is remembered on the row when given. */
	bump(id: string, expiresAt: Date, ip?: string): Promise<{ count: number; ips: string[] }>;
	remove(ids: string[]): Promise<void>;
}

export const mongoAttemptStore: AttemptStore = {
	async read(ids, now) {
		await connectDB();
		const rows = (await AuthAttempt.find({ _id: { $in: ids } }).lean()) as any[];
		const out: Record<string, { count: number; ips: string[] }> = {};
		for (const r of rows) {
			if (r.expiresAt && new Date(r.expiresAt).getTime() <= now) continue; // the TTL sweep is not instant
			out[r._id] = { count: r.count ?? 0, ips: r.ips ?? [] };
		}
		return out;
	},
	async bump(id, expiresAt, ip) {
		await connectDB();
		const update: Record<string, unknown> = { $inc: { count: 1 }, $setOnInsert: { expiresAt } };
		if (ip) update.$addToSet = { ips: ip };
		const go = () => AuthAttempt.findOneAndUpdate({ _id: id }, update, { upsert: true, returnDocument: 'after', lean: true });
		let doc: any;
		try {
			doc = await go();
		} catch (e: any) {
			if (e?.code !== 11000) throw e; // two first failures of a window raced the upsert
			doc = await go();
		}
		const ips: string[] = doc?.ips ?? [];
		if (ips.length > MAX_IPS_KEPT) void AuthAttempt.updateOne({ _id: id }, { $pop: { ips: -1 } }).catch(() => {});
		return { count: doc?.count ?? 1, ips };
	},
	async remove(ids) {
		await connectDB();
		await AuthAttempt.deleteMany({ _id: { $in: ids } });
	}
};

export function windowOf(now: number) {
	const start = Math.floor(now / ATTEMPT_WINDOW_MS) * ATTEMPT_WINDOW_MS;
	return { start, end: start + ATTEMPT_WINDOW_MS };
}

const norm = (s: string, max: number) => s.trim().toLowerCase().slice(0, max);

/** `scope` separates sign-in counters from step-up counters for the same username. */
export function usernameKey(username: string, now: number, scope: 'login' | 'stepup' = 'login'): string {
	const u = norm(username, 100);
	return scope === 'stepup' ? `u:${u}:stepup:${windowOf(now).start}` : `u:${u}:${windowOf(now).start}`;
}
export function ipKey(ip: string, now: number): string {
	return `ip:${norm(ip || 'unknown', 64)}:${windowOf(now).start}`;
}

export type Subject = { username: string; ip?: string | null; scope?: 'login' | 'stepup' };
export type LimitState = { limited: false } | { limited: true; minutes: number; retryAfterSec: number; by: 'username' | 'ip' };

export const tooManyMessage = (minutes: number) =>
	`Too many attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`;

function keysOf(s: Subject, now: number): { u: string; ip: string | null } {
	return { u: usernameKey(s.username, now, s.scope ?? 'login'), ip: s.ip == null ? null : ipKey(s.ip, now) };
}

/** R1: is either counter at its limit? Throws when the counters cannot be read (fail closed). */
export async function checkAttemptLimit(s: Subject, opts: { now?: number; store?: AttemptStore } = {}): Promise<LimitState> {
	const now = opts.now ?? Date.now();
	const store = opts.store ?? mongoAttemptStore;
	const k = keysOf(s, now);
	const rows = await store.read(k.ip ? [k.u, k.ip] : [k.u], now);
	const by = (rows[k.u]?.count ?? 0) >= USERNAME_LIMIT ? 'username' : k.ip && (rows[k.ip]?.count ?? 0) >= IP_LIMIT ? 'ip' : null;
	if (!by) return { limited: false };
	const ms = windowOf(now).end - now;
	return { limited: true, by, minutes: Math.max(1, Math.ceil(ms / 60_000)), retryAfterSec: Math.max(1, Math.ceil(ms / 1000)) };
}

export type FailureRecord = {
	usernameCount: number;
	/** Distinct addresses that failed for this username in the window. */
	addresses: number;
	/** This failure is the first for the username in the window. */
	first: boolean;
	/** This failure brought the username to its limit: it is now locked. */
	locked: boolean;
	minutesLeft: number;
};

/** R2: a failed attempt adds one to both counters. */
export async function recordFailedAttempt(s: Subject, opts: { now?: number; store?: AttemptStore } = {}): Promise<FailureRecord> {
	const now = opts.now ?? Date.now();
	const store = opts.store ?? mongoAttemptStore;
	const k = keysOf(s, now);
	const w = windowOf(now);
	const expiresAt = new Date(w.end);
	const [u] = await Promise.all([
		store.bump(k.u, expiresAt, s.ip ? norm(s.ip, 64) : undefined),
		k.ip ? store.bump(k.ip, expiresAt) : Promise.resolve(null)
	]);
	return {
		usernameCount: u.count,
		addresses: Math.max(1, u.ips.length),
		first: u.count === 1,
		locked: u.count === USERNAME_LIMIT,
		minutesLeft: Math.max(1, Math.ceil((w.end - now) / 60_000))
	};
}

/** R2: a successful attempt deletes the username counter (never the address counter). */
export async function clearUsernameAttempts(s: Subject, opts: { now?: number; store?: AttemptStore } = {}): Promise<void> {
	const now = opts.now ?? Date.now();
	await (opts.store ?? mongoAttemptStore).remove([usernameKey(s.username, now, s.scope ?? 'login')]);
}

/** An in-memory store for unit tests. */
export function memoryAttemptStore(): AttemptStore & { rows: Map<string, { count: number; ips: string[]; expiresAt: number }> } {
	const rows = new Map<string, { count: number; ips: string[]; expiresAt: number }>();
	return {
		rows,
		async read(ids, now) {
			const out: Record<string, { count: number; ips: string[] }> = {};
			for (const id of ids) {
				const r = rows.get(id);
				if (r && r.expiresAt > now) out[id] = { count: r.count, ips: r.ips };
			}
			return out;
		},
		async bump(id, expiresAt, ip) {
			const r = rows.get(id) ?? { count: 0, ips: [], expiresAt: expiresAt.getTime() };
			r.count += 1;
			if (ip && !r.ips.includes(ip)) r.ips.push(ip);
			rows.set(id, r);
			return { count: r.count, ips: r.ips };
		},
		async remove(ids) {
			for (const id of ids) rows.delete(id);
		}
	};
}

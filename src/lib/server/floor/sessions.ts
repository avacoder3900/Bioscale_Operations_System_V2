/**
 * Sessions on the floor (LOCAL-FIRST-1-C Phase 3, Option B, decided 2026-12-11):
 * logging in still needs the internet; people already logged in stay logged in
 * while it is down.
 *
 * Every session the cloud validates on the floor is kept in the floor's own
 * `floor_sessions`: its id (the SHA-256 of the cookie token, the same id the
 * cloud uses; the token itself is never stored), its expiry and the user as the
 * cloud returned it, without passwordHash (no password hash is ever kept on the
 * floor). While the cloud answers, the cloud decides every request as today and
 * the kept copy follows it (a session the cloud no longer knows is dropped here
 * too). While the cloud does not answer, or is too slow, a kept session that has
 * not expired is used. A session the floor never saw cannot be used offline.
 *
 * Option A (mirroring users so new logins work offline) is a later Nice To Have.
 */
import { sha256 } from '@oslojs/crypto/sha2';
import { encodeHexLowerCase } from '@oslojs/encoding';
import { writable, type Doc, type FloorDb } from './db';
import { within, type CloudClient } from './cloud';
import { floorRuntimeRef } from './runtime-ref';

export const SESSIONS = 'floor_sessions';
/** A cloud check slower than this uses the kept session (the cloud may be half up). */
export const CLOUD_CHECK_MS = 6_000;

type Result = { session: Doc | null; user: Doc | null };

export const sessionIdOf = (token: string) => encodeHexLowerCase(sha256(new TextEncoder().encode(token)));

/** The user as kept: everything but password fields. */
export function keptUser(user: Doc): Doc {
	const out: Doc = {};
	for (const [k, v] of Object.entries(user)) if (!/^password/i.test(k)) out[k] = v;
	return JSON.parse(JSON.stringify(out));
}

async function readKept(db: FloorDb, id: string, now: Date): Promise<Result | null> {
	const row = await writable(db, SESSIONS).findOne({ _id: id }).catch(() => null);
	if (!row) return null;
	const expiresAt = new Date(row.expiresAt);
	if (!(expiresAt.getTime() > now.getTime()) || !row.user || row.user.isActive === false) return null;
	return { session: { _id: id, userId: row.userId, expiresAt, keptOnFloor: true }, user: row.user };
}

/**
 * The floor's session check. `validate` is the cloud's (auth.validateSessionToken).
 * `online`: whether the floor thinks the cloud answers now.
 */
export async function validateOnFloor(db: FloorDb | null, token: string, validate: (t: string) => Promise<Result>, online: boolean, now = new Date()): Promise<Result> {
	const id = sessionIdOf(token);
	if (!db) return validate(token);
	if (!online) {
		const kept = await readKept(db, id, now);
		if (kept) return kept;
	}
	let r: Result;
	try {
		r = await within(validate(token), CLOUD_CHECK_MS);
	} catch (e) {
		const kept = await readKept(db, id, now);
		if (kept) return kept;
		throw e;
	}
	const coll = writable(db, SESSIONS);
	if (r.session && r.user) {
		await coll
			.replaceOne({ _id: id }, { _id: id, userId: String(r.user._id), expiresAt: new Date(r.session.expiresAt), user: keptUser(r.user), keptAt: now }, { upsert: true })
			.catch((e) => console.warn('[floor sessions] not kept:', e instanceof Error ? e.message : e));
	} else {
		await coll.deleteOne({ _id: id }).catch(() => {});
	}
	return r;
}

/** Keeps a session the cloud just made or vouched for (a login on the floor), so it works offline at once. */
export async function keepSession(db: FloorDb | null, id: string, expiresAt: Date, user: Doc, now = new Date()): Promise<void> {
	if (!db) return;
	await writable(db, SESSIONS)
		.replaceOne({ _id: id }, { _id: id, userId: String(user._id), expiresAt, user: keptUser(user), keptAt: now }, { upsert: true })
		.catch((e) => console.warn('[floor sessions] not kept:', e instanceof Error ? e.message : e));
}

/** Drops the kept copy (logout on the floor). */
export async function dropKept(db: FloorDb | null, id: string): Promise<void> {
	if (db) await writable(db, SESSIONS).deleteOne({ _id: id }).catch(() => {});
}

/** A floor check whose answer is not known (cloud down, nothing kept): no user, and the cookie is left alone. */
export type FloorSessionResult = Result & { unknown?: true };

/**
 * The cloud's session check over HTTPS (POST /api/agent/floor/session, floor key):
 * the session id only, never the token. Throws when the cloud gives no usable
 * answer, so the kept copy is used.
 */
export function cloudSessionCheck(cloud: CloudClient): (token: string) => Promise<Result> {
	return async (token) => {
		const ans = await cloud.floorPost('session', { sessionId: sessionIdOf(token) });
		if (ans.status !== 200) throw new Error(`Cloud Session Check ${ans.status ?? 'No Answer'}`);
		const b = (ans.body ?? {}) as { session?: { id?: string; userId?: string; expiresAt?: string } | null; user?: Doc | null };
		if (!b.session || !b.user) return { session: null, user: null };
		return { session: { _id: String(b.session.id), userId: String(b.session.userId ?? b.user._id), expiresAt: new Date(String(b.session.expiresAt)) }, user: keptUser(b.user) };
	};
}

/** Only one background cloud check at a time while the floor thinks the cloud is down. */
let probing = false;

/**
 * hooks.server.ts on the floor (Read-Only Floor, 2026-12-11): every session is
 * checked by the cloud's session route, never the Session collection; the kept
 * copy covers the cloud being offline or slow (Phase 3, Option B). While a kept
 * copy is used offline, one background check at a time keeps it honest.
 */
export async function floorValidateSession(token: string): Promise<FloorSessionResult> {
	const rt = await floorRuntimeRef();
	if (!rt) return { session: null, user: null, unknown: true };
	const db = rt.local();
	const check = cloudSessionCheck(rt.cloud);
	// Offline only when the newest cloud call got no answer (any route): a quiet minute is not offline.
	const online = !rt.cloud.recentlyDown();
	try {
		const r = await validateOnFloor(db, token, check, online);
		if (!online && (r.session as Doc | null)?.keptOnFloor && db && !probing) {
			probing = true;
			void validateOnFloor(db, token, check, true)
				.catch(() => {})
				.finally(() => (probing = false));
		}
		return r;
	} catch (e) {
		console.warn('[floor sessions] cloud check failed, nothing kept:', e instanceof Error ? e.message.slice(0, 120) : e);
		return { session: null, user: null, unknown: true };
	}
}

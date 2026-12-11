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

function within<T>(p: Promise<T>, ms: number): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const t = setTimeout(() => reject(new Error('Cloud Too Slow')), ms);
		p.then(
			(v) => {
				clearTimeout(t);
				resolve(v);
			},
			(e) => {
				clearTimeout(t);
				reject(e);
			}
		);
	});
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

/** hooks.server.ts: the floor's check when Phase 3 is on; the cloud's check otherwise. */
export async function floorValidateSession(token: string, validate: (t: string) => Promise<Result>): Promise<Result> {
	const rt = (await import('./runtime')).floorRuntime();
	if (!rt?.cfg.ownsRuns) return validate(token);
	return validateOnFloor(rt.local(), token, validate, rt.cloudOnline());
}

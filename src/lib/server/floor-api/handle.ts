/**
 * The floor write API, cloud side (2026-12-11): POST /api/agent/floor/api/<permission>.
 *
 * Order of checks, each refusal answered before anything is written:
 *
 *   1. body at most the permission's maxBodyBytes (64 KB unless it names more; never over 1 MB)
 *   2. signature: a known, enabled device (floor_devices), its key id, 60 s window,
 *      the signature over method, path, time, nonce, key id, device and body
 *   3. nonce not seen before (floor_api_nonces, insert-only; a repeat is a replay)
 *   4. the permission exists and is in the device's list           404 / 403
 *   5. rate limit per device + permission per minute                429
 *   6. the envelope and `data` against the permission's strict schema   400
 *   7. a requestId already done: its stored result, nothing re-run
 *   8. the acting user: actor.sessionId must be a live session. A queued request
 *      (queueable permissions only) whose session has since ended is taken with the
 *      claimed user, recorded as actorVerified: false. Otherwise 401 Session Expired.
 *   9. the handler, the per-call AuditLog row and the stored result in ONE transaction
 *      (a permission with audit: false writes no per-call AuditLog row; everything else is the same)
 *
 * Signature and permission refusals answer 401 Unauthorized / 403 Forbidden only and
 * log one line (reason, device, permission; never a key, signature or session id).
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { DEFAULT_MAX_BODY_BYTES, FloorApiError, MAX_BODY_BYTES_CAP, PERMISSION_NAME_RE, maxBodyBytesOf, type FloorActor, type FloorPermission } from './define';
import { RECORD_ID_RE, createHelpers, type ModelLike } from './helpers';
import { FLOOR_API_HEADERS, FLOOR_API_MAX_SKEW_S, checkFloorApiHeaderShapes, verifyFloorApiSignature } from './signing';

type Doc = Record<string, any>;

/** The default body limit (a permission may name its own, up to MAX_BODY_BYTES_CAP). */
export const MAX_BODY_BYTES = DEFAULT_MAX_BODY_BYTES;
export { MAX_BODY_BYTES_CAP };
export const MAX_RESULT_BYTES = 16 * 1024;
export const REQUEST_KEEP_MS = 14 * 86_400_000;
/** A queued request's claimed time may be this old at most (the outbox's longest wait). */
export const MAX_QUEUED_AGE_MS = 14 * 86_400_000;
export const RATE_WINDOW_MS = 60_000;
export const SESSION_EXPIRED = 'Session Expired';

export interface FloorDeviceRow {
	_id: string;
	name?: string;
	publicKey: string;
	keyId?: string;
	permissions?: string[];
	disabledAt?: Date | string | null;
}

export interface StoredRequest {
	_id: string;
	device: string;
	permission: string;
	contentHash: string;
	result: unknown;
}

export interface FloorApiDeps {
	getDevice(id: string): Promise<FloorDeviceRow | null>;
	/** Records the nonce; false when it was already there (a replay). */
	takeNonce(key: string, expiresAt: Date): Promise<boolean>;
	/** Adds one to a rate window's counter and returns the new count. */
	counter(key: string, expiresAt: Date): Promise<number>;
	validateSession(sessionId: string): Promise<{ session: Doc | null; user: Doc | null }>;
	findUser(userId: string): Promise<{ _id: string; username: string } | null>;
	findRequest(requestId: string): Promise<StoredRequest | null>;
	transaction<T>(fn: (session: unknown) => Promise<T>): Promise<T>;
	models: { AuditLog: ModelLike; History: ModelLike; Request: ModelLike };
	getPermission(name: string): FloorPermission | undefined;
	now(): number;
	log(line: string): void;
}

export interface FloorApiAnswer {
	status: number;
	body: { ok: true; result: unknown; replayed?: true } | { ok: false; error: string };
	headers?: Record<string, string>;
}

const SESSION_ID_RE = /^[0-9a-f]{64}$/;

export const envelopeSchema = z.strictObject({
	requestId: z.string().regex(/^[A-Za-z0-9_-]{10,64}$/),
	actor: z.strictObject({
		sessionId: z.string().regex(SESSION_ID_RE),
		userId: z.string().regex(RECORD_ID_RE).optional(),
		username: z.string().min(1).max(200).optional(),
		at: z.string().max(40).optional()
	}),
	target: z.strictObject({ id: z.string().regex(RECORD_ID_RE) }).optional(),
	data: z.unknown()
});
export type FloorApiEnvelope = z.infer<typeof envelopeSchema>;

/** JSON with object keys sorted, so the same content always hashes the same. */
export function stableStringify(v: unknown): string {
	if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
	if (v && typeof v === 'object') {
		return `{${Object.keys(v)
			.sort()
			.filter((k) => (v as Doc)[k] !== undefined)
			.map((k) => `${JSON.stringify(k)}:${stableStringify((v as Doc)[k])}`)
			.join(',')}}`;
	}
	return JSON.stringify(v ?? null);
}

export const contentHashOf = (permission: string, target: unknown, data: unknown) =>
	createHash('sha256').update(stableStringify({ permission, target: target ?? null, data: data ?? null })).digest('hex');

const fail = (status: number, error: string, headers?: Record<string, string>): FloorApiAnswer => ({ status, body: { ok: false, error }, ...(headers ? { headers } : {}) });

/** Short, field-level text for a refused schema (the caller is an authenticated device). */
function issuesText(err: z.ZodError): string {
	const parts = err.issues.slice(0, 5).map((i) => {
		const path = i.path.join('.');
		if (i.code === 'unrecognized_keys') return `${path ? `${path}.` : ''}${(i as { keys?: string[] }).keys?.join(',') ?? ''} Not Allowed`;
		return path || i.code;
	});
	return parts.join('; ').slice(0, 300);
}

/** Seconds to wait when over the permission's limit; null to go ahead. Fails open when the counter store is down. */
export async function rateLimited(deps: Pick<FloorApiDeps, 'counter' | 'log'>, device: string, perm: FloorPermission, nowMs: number): Promise<number | null> {
	const start = Math.floor(nowMs / RATE_WINDOW_MS) * RATE_WINDOW_MS;
	const end = start + RATE_WINDOW_MS;
	let count: number;
	try {
		count = await deps.counter(`${device}|${perm.name}|${start}`, new Date(end + RATE_WINDOW_MS));
	} catch (e) {
		deps.log(`[floor-api] rate limit counter unavailable: ${e instanceof Error ? e.name : 'error'}`);
		return null;
	}
	return count > perm.rateLimit.perMin ? Math.max(1, Math.ceil((end - nowMs) / 1000)) : null;
}

/**
 * The body, read no further than `limit` bytes: null when it is longer (a body with no
 * or a false content-length cannot make the handler hold more than the limit).
 */
export async function readBodyUpTo(request: Request, limit: number): Promise<Uint8Array | null> {
	if (!request.body) return new Uint8Array(await request.arrayBuffer());
	const reader = request.body.getReader();
	const parts: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > limit) {
			await reader.cancel().catch(() => {});
			return null;
		}
		parts.push(value);
	}
	const out = new Uint8Array(total);
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.byteLength;
	}
	return out;
}

export function createFloorApiHandler(deps: FloorApiDeps) {
	const warned = new Map<string, { at: number; held: number }>();
	/** One line per reason per minute, with a count of the lines held back. */
	function refuse(reason: string, device: string, permission: string, status: number, error: string): FloorApiAnswer {
		const now = deps.now();
		const key = `${reason}|${device}|${permission}`;
		const w = warned.get(key);
		if (w && now - w.at < 60_000) w.held++;
		else {
			if (warned.size > 500) warned.clear();
			warned.set(key, { at: now, held: 0 });
			deps.log(`[floor-api] refused (${reason}) device=${device} permission=${permission}${w?.held ? ` (+${w.held} held back)` : ''}`);
		}
		return fail(status, error);
	}

	async function resolveActor(env: FloorApiEnvelope, perm: FloorPermission, nowMs: number): Promise<FloorActor | FloorApiAnswer> {
		const { session, user } = await deps.validateSession(env.actor.sessionId);
		if (session && user) {
			const userId = String(user._id);
			if (env.actor.userId && env.actor.userId !== userId) return fail(403, 'Actor Mismatch');
			return { verified: true, userId, username: String(user.username ?? userId) };
		}
		if (!perm.queueable) return fail(401, SESSION_EXPIRED);
		const { userId, username, at } = env.actor;
		const claimedAt = at ? new Date(at) : null;
		const t = claimedAt?.getTime() ?? NaN;
		if (!userId || !username || !Number.isFinite(t) || t > nowMs + FLOOR_API_MAX_SKEW_S * 1000 || t < nowMs - MAX_QUEUED_AGE_MS) return fail(401, SESSION_EXPIRED);
		const known = await deps.findUser(userId);
		if (!known || known.username !== username) return fail(401, SESSION_EXPIRED);
		return { verified: false, userId, username, claimedAt: claimedAt! };
	}

	function replay(stored: StoredRequest, device: string, permission: string, hash: string): FloorApiAnswer {
		if (stored.device !== device || stored.permission !== permission || stored.contentHash !== hash) return fail(409, 'Request Id Reused');
		return { status: 200, body: { ok: true, result: stored.result ?? null, replayed: true } };
	}

	return async function handle(request: Request, permissionName: string): Promise<FloorApiAnswer> {
		const h = (n: string) => request.headers.get(n) ?? '';
		const deviceHdr = /^[a-z0-9-]{1,32}$/.test(h(FLOOR_API_HEADERS.device)) ? h(FLOOR_API_HEADERS.device) : '?';
		const permLabel = PERMISSION_NAME_RE.test(permissionName) ? permissionName : '?';
		if (request.method !== 'POST') return fail(405, 'Method Not Allowed');

		// 1. Body. The limit is the named permission's own (an unknown name gets the default);
		// nothing about the permission is trusted yet, only its size limit is looked up.
		let limit = MAX_BODY_BYTES;
		try {
			limit = permLabel === '?' ? MAX_BODY_BYTES : maxBodyBytesOf(deps.getPermission(permissionName));
		} catch {
			limit = MAX_BODY_BYTES;
		}
		const declared = Number(request.headers.get('content-length'));
		if (Number.isFinite(declared) && declared > limit) return fail(413, 'Body Too Large');
		let body: Uint8Array | null;
		try {
			body = await readBodyUpTo(request, limit);
		} catch {
			return fail(400, 'Body Not Readable');
		}
		if (!body || body.byteLength > limit) return fail(413, 'Body Too Large');

		// 2. Device and signature.
		const shape = checkFloorApiHeaderShapes(h);
		if (!shape.ok) return refuse(shape.reason, deviceHdr, permLabel, 401, 'Unauthorized');
		const nowMs = deps.now();
		let device: FloorDeviceRow | null;
		try {
			device = await deps.getDevice(deviceHdr);
		} catch (e) {
			deps.log(`[floor-api] device not read: ${e instanceof Error ? e.name : 'error'}`);
			return fail(503, 'Not Available');
		}
		if (!device) return refuse('unknown device', deviceHdr, permLabel, 401, 'Unauthorized');
		if (device.disabledAt) return refuse('device disabled', deviceHdr, permLabel, 401, 'Unauthorized');
		const sig = verifyFloorApiSignature(device.publicKey, h, { method: request.method, url: request.url, body }, nowMs);
		if (!sig.ok) return refuse(sig.reason, deviceHdr, permLabel, 401, 'Unauthorized');

		// 3. Nonce: only a verified one is stored, so junk cannot fill the store.
		try {
			const fresh = await deps.takeNonce(`${device._id}:${h(FLOOR_API_HEADERS.nonce)}`, new Date(nowMs + (2 * FLOOR_API_MAX_SKEW_S + 1) * 1000));
			if (!fresh) return refuse('replayed nonce', deviceHdr, permLabel, 401, 'Unauthorized');
		} catch (e) {
			deps.log(`[floor-api] nonce not stored: ${e instanceof Error ? e.name : 'error'}`);
			return fail(503, 'Not Available');
		}

		// 4. Permission.
		const perm = permLabel === '?' ? undefined : deps.getPermission(permissionName);
		if (!perm) return refuse('unknown permission', deviceHdr, permLabel, 404, 'Unknown Permission');
		const allowed = device.permissions ?? [];
		if (!allowed.includes('*') && !allowed.includes(perm.name)) return refuse('permission not allowed', deviceHdr, permLabel, 403, 'Forbidden');

		// 5. Rate.
		const wait = await rateLimited(deps, device._id, perm, nowMs);
		if (wait !== null) return { ...refuse('rate limit', deviceHdr, permLabel, 429, 'Too Many Requests'), headers: { 'retry-after': String(wait) } };

		// 6. Envelope and data.
		let raw: unknown;
		try {
			raw = JSON.parse(Buffer.from(body).toString('utf8'));
		} catch {
			return fail(400, 'Body Must Be JSON');
		}
		const env = envelopeSchema.safeParse(raw);
		if (!env.success) return fail(400, `Bad Request: ${issuesText(env.error)}`);
		if (perm.target === 'required' && !env.data.target) return fail(400, 'Target Required');
		if (perm.target === 'none' && env.data.target) return fail(400, 'Target Not Allowed');
		const data = perm.schema.safeParse(env.data.data);
		if (!data.success) return fail(400, `Invalid Data: ${issuesText(data.error)}`);
		const requestId = env.data.requestId;
		const hash = contentHashOf(perm.name, env.data.target, env.data.data);

		try {
			// 7. Done before: the stored answer.
			const stored = await deps.findRequest(requestId);
			if (stored) return replay(stored, device._id, perm.name, hash);

			// 8. Acting user.
			const actor = await resolveActor(env.data, perm, nowMs);
			if ('status' in actor) return actor;

			// 9. The write, its audit row and the stored result together.
			const now = new Date(nowMs);
			const result = await deps.transaction(async (session) => {
				const helpers = createHelpers({
					session,
					device: device._id,
					actor,
					requestId,
					permission: perm.name,
					operators: perm.operators,
					now,
					AuditLog: deps.models.AuditLog,
					History: deps.models.History
				});
				const out = (await perm.handler({
					device: { id: device._id, name: device.name ?? device._id },
					actor,
					target: env.data.target ?? null,
					data: data.data,
					requestId,
					permission: perm.name,
					now,
					helpers
				})) ?? null;
				const json = JSON.stringify(out);
				if (json === undefined || json.length > MAX_RESULT_BYTES) throw new Error(`floor-api: ${perm.name} result too large or not JSON`);
				// audit: false (motion.floorHeartbeat): the permission's own row is the record; no per-call row.
				if (perm.audit !== false) {
					await helpers.audit(`floor_api.${perm.name}`, {
						tableName: 'floor_api_requests',
						recordId: requestId,
						newData: {
							device: device._id,
							permission: perm.name,
							targetId: env.data.target?.id ?? null,
							userId: actor.userId,
							actorVerified: actor.verified,
							...(actor.verified ? {} : { claimedAt: actor.claimedAt })
						},
						reason: actor.verified ? undefined : 'Queued Request Sent After The Session Ended'
					});
				}
				const kept = JSON.parse(json);
				await deps.models.Request.create(
					[{ _id: requestId, device: device._id, permission: perm.name, contentHash: hash, result: kept, at: now, expiresAt: new Date(nowMs + REQUEST_KEEP_MS) }],
					{ session }
				);
				return kept;
			});
			return { status: 200, body: { ok: true, result } };
		} catch (e) {
			if (e instanceof FloorApiError) return fail(e.status, e.message.slice(0, 200));
			if ((e as { code?: number })?.code === 11000) {
				// The same requestId finished on another call meanwhile.
				const stored = await deps.findRequest(requestId).catch(() => null);
				if (stored) return replay(stored, device._id, perm.name, hash);
			}
			deps.log(`[floor-api] ${perm.name} failed: ${e instanceof Error ? `${e.name}: ${e.message.slice(0, 200)}` : 'error'}`);
			return fail(500, 'Write Failed');
		}
	};
}

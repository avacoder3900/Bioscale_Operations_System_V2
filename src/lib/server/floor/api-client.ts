/**
 * The floor's side of the Floor Write API (2026-12-11): every write the floor
 * needs in the cloud goes through floorApi(permission, ...), signed with this
 * device's key, to POST <FLOOR_CLOUD_URL>/api/agent/floor/api/<permission>.
 *
 *   const r = await floorApi('logs.appendAudit', { data: {...} }, { actor, queue: true });
 *   // { ok: true, result } | { ok: true, queued: true, seq } | { ok: false, status, error }
 *
 * actor: the logged-in user (locals.user) and the session id (sessionIdOf(cookie token)).
 * Offline (no answer, or a 5xx) with `queue: true` and a queueable permission: the
 * request goes into the floor outbox (kind 'api') and is sent later in seq order,
 * with the same requestId, so it is applied once. Otherwise: Needs The Internet.
 *
 * The key file (FLOOR_DEVICE_KEY_FILE, default ~/bims-floor/floor-device.key) is
 * made by scripts/floor-device-key.ts and read once per process; it is never logged.
 * Floor only: nothing off the floor imports this module.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { nanoid } from 'nanoid';
import { env } from '$env/dynamic/private';
import { parseFloorDeviceKey, signFloorApiRequest, type FloorDeviceKeyFile } from '$lib/server/floor-api/signing';
import { CLOUD_TIMEOUT_MS, isOk, isPermanent, type FetchLike } from './cloud';
import { secureCloudUrl } from './relay';
import type { SendResult } from './outbox';
import { floorRuntimeRef } from './runtime-ref';

export const FLOOR_API_PATH = '/api/agent/floor/api';
export const NEEDS_INTERNET = 'Needs The Internet';
export const NOT_QUEUEABLE = 'Not Queueable';
export const API_SCOPE = 'api';

type Env = Record<string, string | undefined>;

export interface FloorApiActor {
	/** The session id: SHA-256 hex of the cookie token (sessions.ts sessionIdOf). */
	sessionId: string;
	userId: string;
	username: string;
}

export interface FloorApiRequestParts {
	target?: { id: string };
	data: unknown;
}

export interface FloorApiOptions {
	actor: FloorApiActor;
	/** Queue offline (queueable permissions only). Default false. */
	queue?: boolean;
	/** The idempotency key; a new one by default. Pass one to retry the same write. */
	requestId?: string;
}

export type FloorApiResult =
	| { ok: true; result: unknown; replayed?: boolean }
	| { ok: true; queued: true; seq: number; requestId: string }
	| { ok: false; status: number | null; error: string };

export interface ApiClientDeps {
	cloudUrl: string;
	key(): FloorDeviceKeyFile;
	fetchImpl?: FetchLike;
	now?: () => number;
	/** Whether the permission may be queued (the registry's `queueable`). */
	isQueueable(permission: string): boolean | Promise<boolean>;
	/** Puts the unsigned request in the outbox; returns its seq. Absent: nothing can be queued. */
	enqueue?: (payload: { permission: string; bodyJson: string }) => Promise<number>;
}

interface Answer {
	status: number | null;
	body: Record<string, any> | null;
	error: string | null;
}

/** The key file's path: FLOOR_DEVICE_KEY_FILE, else ~/bims-floor/floor-device.key. */
export function deviceKeyPath(e: Env = env): string {
	return (e.FLOOR_DEVICE_KEY_FILE ?? '').trim() || join(homedir(), 'bims-floor', 'floor-device.key');
}

/** Signs and posts one request body (a JSON string). Never throws. */
export async function sendSigned(deps: Pick<ApiClientDeps, 'cloudUrl' | 'key' | 'fetchImpl' | 'now'>, permission: string, bodyJson: string): Promise<Answer> {
	if (!secureCloudUrl(deps.cloudUrl)) return { status: null, body: null, error: 'Cloud Url Not Https' };
	const url = `${deps.cloudUrl}${FLOOR_API_PATH}/${encodeURIComponent(permission)}`;
	let headers: Record<string, string>;
	try {
		headers = signFloorApiRequest(deps.key(), { method: 'POST', url, body: bodyJson }, { nowMs: (deps.now ?? Date.now)() });
	} catch (e) {
		return { status: null, body: null, error: e instanceof Error ? e.message.slice(0, 120) : 'Device Key Missing' };
	}
	try {
		const res = await (deps.fetchImpl ?? ((u, i) => fetch(u, i)))(url, {
			method: 'POST',
			headers: { ...headers, 'content-type': 'application/json' },
			body: bodyJson,
			signal: AbortSignal.timeout(CLOUD_TIMEOUT_MS)
		});
		const text = await res.text();
		let body: Record<string, any> | null = null;
		try {
			body = text ? (JSON.parse(text) as Record<string, any>) : null;
		} catch {
			body = null;
		}
		const error = isOk(res.status) ? null : String(body?.error ?? `HTTP ${res.status}`).slice(0, 300);
		return { status: res.status, body, error };
	} catch (e) {
		return { status: null, body: null, error: e instanceof Error ? e.message.slice(0, 200) : 'No Answer' };
	}
}

const offline = (a: Answer) => a.status === null || a.status >= 500;

/** floorApi with its dependencies given (tests; the live one is floorApi). */
export async function floorApiWith(deps: ApiClientDeps, permission: string, req: FloorApiRequestParts, opts: FloorApiOptions): Promise<FloorApiResult> {
	const requestId = opts.requestId ?? nanoid(21);
	const at = new Date((deps.now ?? Date.now)()).toISOString();
	const bodyJson = JSON.stringify({
		requestId,
		actor: { sessionId: opts.actor.sessionId, userId: opts.actor.userId, username: opts.actor.username, at },
		...(req.target ? { target: { id: req.target.id } } : {}),
		data: req.data
	});
	const ans = await sendSigned(deps, permission, bodyJson);
	if (!offline(ans)) {
		if (isOk(ans.status) && ans.body?.ok === true) return { ok: true, result: ans.body.result ?? null, ...(ans.body.replayed ? { replayed: true } : {}) };
		return { ok: false, status: ans.status, error: ans.error ?? 'Refused' };
	}
	if (opts.queue && deps.enqueue) {
		if (!(await deps.isQueueable(permission))) return { ok: false, status: ans.status, error: NOT_QUEUEABLE };
		const seq = await deps.enqueue({ permission, bodyJson });
		return { ok: true, queued: true, seq, requestId };
	}
	return { ok: false, status: ans.status, error: NEEDS_INTERNET };
}

/**
 * Sends a queued 'api' outbox entry (forward.ts). The body goes as it was queued
 * (same requestId); a fresh signature is made now. A refused session (Session
 * Expired) or any other 4xx but 401/408/429 is permanent: the entry is parked.
 */
export async function sendQueuedApi(deps: Pick<ApiClientDeps, 'cloudUrl' | 'key' | 'fetchImpl' | 'now'>, payload: Record<string, unknown>): Promise<SendResult> {
	const permission = typeof payload.permission === 'string' ? payload.permission : '';
	const bodyJson = typeof payload.bodyJson === 'string' ? payload.bodyJson : '';
	if (!permission || !bodyJson) return { ok: false, permanent: true, error: 'Api Entry Unreadable' };
	const ans = await sendSigned(deps, permission, bodyJson);
	if (isOk(ans.status) && ans.body?.ok === true) return { ok: true, result: { result: ans.body.result ?? null, replayed: !!ans.body.replayed } };
	const permanent = isPermanent(ans.status) || (ans.status === 401 && ans.error === 'Session Expired');
	return { ok: false, permanent, error: `${ans.status ?? 'No Answer'}: ${ans.error ?? ''}` };
}

// ── live ───────────────────────────────────────────────────────────────────

let keyCache: FloorDeviceKeyFile | null = null;

/** This device's key, read once. Throws Device Key Missing (the reason is never the key). */
export function liveDeviceKey(): FloorDeviceKeyFile {
	if (keyCache) return keyCache;
	try {
		keyCache = parseFloorDeviceKey(readFileSync(deviceKeyPath(), 'utf8'));
	} catch (e) {
		const why = e instanceof Error && /Inconsistent|Unreadable/.test(e.message) ? e.message : 'Device Key Missing';
		throw new Error(why);
	}
	return keyCache;
}

async function liveDeps(): Promise<ApiClientDeps | null> {
	const rt = await floorRuntimeRef();
	if (!rt) return null;
	return {
		cloudUrl: rt.cfg.cloudUrl,
		key: liveDeviceKey,
		isQueueable: async (name) => (await import('$lib/server/floor-api/registry')).getPermission(name)?.queueable === true,
		enqueue: async (payload) => {
			const db = rt.local();
			if (!db || !rt.outbox) throw new Error(NEEDS_INTERNET);
			const { addEntry } = await import('./outbox');
			const seq = await db.withTransaction((s) => addEntry(db, s, { scope: API_SCOPE, kind: 'api', payload }));
			rt.outbox.added(API_SCOPE);
			return seq;
		}
	};
}

/** The floor's one way to write to the cloud. See the module comment. */
export async function floorApi(permission: string, req: FloorApiRequestParts, opts: FloorApiOptions): Promise<FloorApiResult> {
	const deps = await liveDeps();
	if (!deps) return { ok: false, status: null, error: 'Floor Not Running' };
	try {
		return await floorApiWith(deps, permission, req, opts);
	} catch (e) {
		return { ok: false, status: null, error: e instanceof Error ? e.message.slice(0, 120) : NEEDS_INTERNET };
	}
}

/** The forward loop's sender for 'api' entries. */
export function liveQueuedApiSender(cloudUrl: string): (payload: Record<string, unknown>) => Promise<SendResult> {
	return (payload) => sendQueuedApi({ cloudUrl, key: liveDeviceKey }, payload);
}

/** Tests only. */
export function _resetDeviceKeyCache(): void {
	keyCache = null;
}

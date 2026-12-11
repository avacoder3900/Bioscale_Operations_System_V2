/**
 * How a floor write API permission is written (2026-12-11). One permission = one
 * kind of write, addressed by id, through the helpers only (helpers.ts).
 *
 *   export const appendAudit = definePermission({
 *     name: 'logs.appendAudit',          // '<group>.<camelCase>'
 *     group: 'logs',
 *     queueable: true,                   // may be sent later from the floor outbox
 *     rateLimit: { perMin: 120 },
 *     target: 'none',                    // or 'required': body.target.id is the record
 *     audit: false,                      // optional: no per-call AuditLog row (default: one per call)
 *     maxBodyBytes: 256 * 1024,          // optional: the request body limit (default 64 KB, at most 1 MB)
 *     schema: z.strictObject({ ... }),   // strict: unknown keys are refused
 *     handler: async (ctx) => { ...ctx.helpers.insertOne(...); return { id } }
 *   });
 */
import { z } from 'zod';
import type { FloorApiHelpers } from './helpers';

export const PERMISSION_GROUPS = ['runs', 'motion', 'opentron', 'logs', 'sessions', 'settings', 'records'] as const;
export type PermissionGroup = (typeof PERMISSION_GROUPS)[number];

export const PERMISSION_NAME_RE = /^[a-z]+\.[a-z][A-Za-z0-9]{1,47}$/;

/** Update operators besides $set/$push/$addToSet/$inc that a permission may declare. */
export const EXTRA_OPERATORS = ['$unset', '$pull', '$min', '$max'] as const;
export type ExtraOperator = (typeof EXTRA_OPERATORS)[number];

/** A request body's limit when the permission names none. */
export const DEFAULT_MAX_BODY_BYTES = 64 * 1024;
/** No permission may take a larger body than this. */
export const MAX_BODY_BYTES_CAP = 1024 * 1024;

/** A refusal a handler (or helper) throws: the caller gets this status and message. */
export class FloorApiError extends Error {
	constructor(
		readonly status: number,
		message: string
	) {
		super(message);
		this.name = 'FloorApiError';
	}
}

/** Who the write is for. `verified: false`: a queued request whose session ended before it was sent. */
export type FloorActor =
	| { verified: true; userId: string; username: string }
	| { verified: false; userId: string; username: string; claimedAt: Date };

export interface FloorApiCtx<D> {
	device: { id: string; name: string };
	actor: FloorActor;
	/** The record this call is about (permissions with target: 'required'); null otherwise. */
	target: { id: string } | null;
	data: D;
	requestId: string;
	permission: string;
	now: Date;
	helpers: FloorApiHelpers;
}

export interface PermissionSpec<S extends z.ZodObject> {
	name: string;
	group: PermissionGroup;
	/** True: the floor may queue it offline and send it later, even after the session ended. */
	queueable: boolean;
	rateLimit: { perMin: number };
	/** 'required': the body must carry target.id; 'none' (default): it must not. */
	target?: 'required' | 'none';
	/** Update operators beyond $set/$push/$addToSet/$inc this permission's updateById may use. */
	operators?: ExtraOperator[];
	/**
	 * false: no per-call AuditLog row (wave 3). Only for a high-volume call whose own
	 * write is the record (motion.floorHeartbeat: a floor_liveness row every 30 s).
	 * The signature, nonce, rate limit, idempotency and stored result are unchanged.
	 * Default true.
	 */
	audit?: boolean;
	/** The request body limit in bytes (wave 3). Default 64 KB; at most MAX_BODY_BYTES_CAP (1 MB). */
	maxBodyBytes?: number;
	/** A z.strictObject for `data`. */
	schema: S;
	/** Returns a small JSON-able result (stored for the requestId, at most 16 KB). */
	handler: (ctx: FloorApiCtx<z.infer<S>>) => Promise<unknown>;
}

export interface FloorPermission {
	name: string;
	group: PermissionGroup;
	queueable: boolean;
	rateLimit: { perMin: number };
	target: 'required' | 'none';
	operators: readonly ExtraOperator[];
	/** Optional so a permission object built before wave 3 still fits; read as `!== false`. */
	audit?: boolean;
	/** Optional for the same reason; read through maxBodyBytesOf(). */
	maxBodyBytes?: number;
	schema: z.ZodObject;
	handler: (ctx: FloorApiCtx<any>) => Promise<unknown>;
}

/** The body limit a permission takes: its own (capped at 1 MB), else 64 KB. */
export function maxBodyBytesOf(perm: Pick<FloorPermission, 'maxBodyBytes'> | undefined | null): number {
	const n = perm?.maxBodyBytes;
	if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) return DEFAULT_MAX_BODY_BYTES;
	return Math.min(n, MAX_BODY_BYTES_CAP);
}

/** True when the schema refuses unknown keys (z.strictObject). */
export function isStrictObject(schema: unknown): boolean {
	const def = (schema as { _zod?: { def?: { type?: string; catchall?: { _zod?: { def?: { type?: string } } } } } })?._zod?.def;
	return def?.type === 'object' && def.catchall?._zod?.def?.type === 'never';
}

/** Checks the definition and freezes it. Throws at import time on a malformed one. */
export function definePermission<S extends z.ZodObject>(spec: PermissionSpec<S>): FloorPermission {
	if (!PERMISSION_NAME_RE.test(spec.name)) throw new Error(`floor-api: bad permission name ${spec.name}`);
	if (!PERMISSION_GROUPS.includes(spec.group)) throw new Error(`floor-api: unknown group ${spec.group}`);
	if (!spec.name.startsWith(`${spec.group}.`)) throw new Error(`floor-api: ${spec.name} is not in group ${spec.group}`);
	if (!isStrictObject(spec.schema)) throw new Error(`floor-api: ${spec.name} schema must be a z.strictObject`);
	const perMin = spec.rateLimit?.perMin;
	if (!Number.isInteger(perMin) || perMin < 1 || perMin > 6000) throw new Error(`floor-api: ${spec.name} rateLimit.perMin must be 1..6000`);
	for (const op of spec.operators ?? []) if (!EXTRA_OPERATORS.includes(op)) throw new Error(`floor-api: ${spec.name} operator ${op} not allowed`);
	if (spec.audit !== undefined && typeof spec.audit !== 'boolean') throw new Error(`floor-api: ${spec.name} audit must be true or false`);
	const maxBody = spec.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
	if (!Number.isInteger(maxBody) || maxBody < 1024 || maxBody > MAX_BODY_BYTES_CAP) throw new Error(`floor-api: ${spec.name} maxBodyBytes must be 1024..${MAX_BODY_BYTES_CAP}`);
	return Object.freeze({
		name: spec.name,
		group: spec.group,
		queueable: spec.queueable === true,
		rateLimit: Object.freeze({ perMin }),
		target: spec.target ?? 'none',
		operators: Object.freeze([...(spec.operators ?? [])]),
		audit: spec.audit !== false,
		maxBodyBytes: maxBody,
		schema: spec.schema,
		handler: spec.handler as FloorPermission['handler']
	});
}

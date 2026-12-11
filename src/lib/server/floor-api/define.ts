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
	schema: z.ZodObject;
	handler: (ctx: FloorApiCtx<any>) => Promise<unknown>;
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
	return Object.freeze({
		name: spec.name,
		group: spec.group,
		queueable: spec.queueable === true,
		rateLimit: Object.freeze({ perMin }),
		target: spec.target ?? 'none',
		operators: Object.freeze([...(spec.operators ?? [])]),
		schema: spec.schema,
		handler: spec.handler as FloorPermission['handler']
	});
}

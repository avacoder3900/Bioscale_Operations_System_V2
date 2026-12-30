/**
 * The floor's writes for robot motion and the Opentrons (Floor Write API wave 2, 2026-12-11).
 *
 * On the floor (floorEnabled()) the motion and opentron call sites write Atlas only
 * through the signed Floor Write API (api-client.ts floorApi). Off the floor every
 * caller keeps its own direct write; these helpers say which way to go.
 *
 *   floorWritesOn()          true on the floor: use floorWriteNow / floorRecord
 *   floorWriteNow(p, req)    a write the next step depends on (it gates a move):
 *                            sent now, never queued; throws FloorWriteError when not taken
 *   floorRecord(p, req)      a record of something that already happened: sent now,
 *                            or queued offline; never throws, never fails the action
 *   auditRow(row)            one AuditLog row: logs.appendAudit on the floor, AuditLog.create off it
 *
 * The acting user and session come from the request (hooks.server.ts withArmActor):
 * the session id only, never the cookie token. api-client.ts is imported only on the floor.
 */
import { AuditLog, generateId } from '$lib/server/db';
import { RECORD_ID_RE } from '../floor-api/helpers';
export { MAX_SNAPSHOT_CHARS } from './motion-limits';
import { currentArmActor } from '../robot-arm-move-log';
import { floorEnabled } from './config';
import type { FloorApiActor, FloorApiRequestParts, FloorApiResult } from './api-client';

export const NOT_SIGNED_IN = 'Not Signed In';
/** logs.appendAudit takes details up to 16 KB of JSON. */
export const AUDIT_DETAILS_MAX = 16_000;

export class FloorWriteError extends Error {
	constructor(
		readonly status: number,
		message: string
	) {
		super(message);
		this.name = 'FloorWriteError';
	}
}

type ApiFn = (permission: string, req: FloorApiRequestParts, opts: { actor: FloorApiActor; queue?: boolean }) => Promise<FloorApiResult>;

let apiImpl: ApiFn | null = null;
async function api(): Promise<ApiFn> {
	return apiImpl ?? (await import('./api-client')).floorApi;
}

/** Tests only: replace floorApi. */
export function _setFloorApi(fn: ApiFn | null): void {
	apiImpl = fn;
}

/** True on the floor: the motion and opentron writes go through the Floor Write API. */
export function floorWritesOn(): boolean {
	return floorEnabled();
}

/** The acting user and session of the request being handled; null outside a signed-in request. */
export function floorActorNow(): FloorApiActor | null {
	const a = currentArmActor();
	if (!a?.user || !a.sessionId) return null;
	return { sessionId: a.sessionId, userId: a.user._id, username: a.user.username };
}

/** A write the next step depends on: sent now, never queued. Returns the permission's result. */
export async function floorWriteNow(permission: string, req: FloorApiRequestParts): Promise<unknown> {
	const actor = floorActorNow();
	if (!actor) throw new FloorWriteError(401, NOT_SIGNED_IN);
	const r = await (await api())(permission, req, { actor });
	if (!r.ok) throw new FloorWriteError(r.status ?? 503, r.error);
	return 'queued' in r ? null : r.result;
}

/**
 * A record of something that already happened: sent now, or queued while offline.
 * Never throws: the action it records has happened and must not fail for its record.
 */
export async function floorRecord(permission: string, req: FloorApiRequestParts): Promise<FloorApiResult | null> {
	try {
		const actor = floorActorNow();
		if (!actor) {
			console.warn(`[floor] ${permission} not written: no signed-in request`);
			return null;
		}
		const r = await (await api())(permission, req, { actor, queue: true });
		if (!r.ok) console.warn(`[floor] ${permission} not written: ${r.error}`);
		return r;
	} catch (e) {
		console.warn(`[floor] ${permission} not written:`, e instanceof Error ? e.message : e);
		return null;
	}
}

export interface AuditRowInput {
	tableName: string;
	recordId: string;
	action: string;
	newData?: Record<string, unknown>;
	oldData?: unknown;
	changedBy: string;
	changedAt?: Date;
	reason?: string;
}

/** Details that fit logs.appendAudit: plain JSON, at most AUDIT_DETAILS_MAX; a larger one keeps its keys only. */
export function auditDetails(row: Pick<AuditRowInput, 'newData' | 'oldData' | 'recordId'>): Record<string, unknown> {
	const raw: Record<string, unknown> = { ...(row.newData ?? {}) };
	if (row.oldData !== undefined) raw.oldData = row.oldData;
	if (!RECORD_ID_RE.test(row.recordId)) raw.recordId = row.recordId;
	const json = JSON.stringify(raw);
	if (json.length <= AUDIT_DETAILS_MAX) return JSON.parse(json) as Record<string, unknown>;
	return { truncated: true, bytes: json.length, keys: Object.keys(raw).slice(0, 100) };
}

/**
 * A record sent in the background: the action it records has already happened and its
 * answer does not wait for the cloud (offline, floorApi waits out its timeout before it
 * queues). The floor BIMS is a long-lived process, so the promise runs to the end.
 */
export function floorRecordLater(permission: string, req: FloorApiRequestParts): void {
	void floorRecord(permission, req);
}

/**
 * One AuditLog row for a motion / opentron action. Off the floor: AuditLog.create, awaited
 * as before. On the floor: logs.appendAudit in the background (floorRecordLater).
 */
export async function auditRow(row: AuditRowInput): Promise<void> {
	if (!floorWritesOn()) {
		// The caller has connected already (as the AuditLog.create calls this replaces did).
		await AuditLog.create({ _id: generateId(), ...row, changedAt: row.changedAt ?? new Date() });
		return;
	}
	floorRecordLater('logs.appendAudit', {
		data: {
			tableName: row.tableName,
			...(RECORD_ID_RE.test(row.recordId) ? { recordId: row.recordId } : {}),
			action: row.action,
			details: auditDetails(row),
			...(row.reason ? { reason: row.reason.slice(0, 500) } : {})
		}
	});
}

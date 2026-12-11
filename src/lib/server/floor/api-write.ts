/**
 * Call sites' way into the Floor Write API (wave 2, 2026-12-11).
 *
 *   if (onFloor()) await floorWrite('settings.updatePose', { target: { id }, data: { set: { name } } });
 *   else await RobotArmPose.updateOne(...);            // off the floor: exactly as before
 *
 * The acting user is the request's: hooks.server.ts runs every floor request inside
 * withFloorActor({ sessionId, userId, username }), so helpers deep in lib/server need
 * no extra argument. A write with no signed-in request around it (a timer) is refused.
 *
 * Edits need the internet: offline they fail with "Needs The Internet". Only a pure
 * record of something already done (an audit row, a test run, a recording already
 * moved to R2) passes `queue: true` and goes into the floor outbox when offline.
 *
 * Light on purpose: hooks.server.ts imports it, so the client is loaded on first use.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { floorEnabled } from './config';

export interface FloorActorRef {
	/** SHA-256 hex of the session cookie token (locals.session._id). */
	sessionId: string;
	userId: string;
	username: string;
}

const store = new AsyncLocalStorage<FloorActorRef>();

/** Runs `fn` with the request's user on hand for floorWrite (hooks.server.ts, floor only). */
export function withFloorActor<T>(actor: FloorActorRef, fn: () => T): T {
	return store.run(actor, fn);
}

export const currentFloorActor = (): FloorActorRef | null => store.getStore() ?? null;

/** True on the floor server (BIMS_ROLE=floor with its local database): writes go through floorWrite. */
export function onFloor(): boolean {
	return floorEnabled();
}

/** A refused or unsent floor write. `message` is short and shown to the operator. */
export class FloorWriteError extends Error {
	constructor(
		readonly status: number,
		message: string
	) {
		super(message);
		this.name = 'FloorWriteError';
	}
}

export interface FloorWriteRequest {
	target?: { id: string };
	data: unknown;
}

type Sender = (permission: string, req: FloorWriteRequest, opts: { actor: FloorActorRef; queue?: boolean }) => Promise<{ ok: true; result?: unknown; queued?: true } | { ok: false; status: number | null; error: string }>;

let sender: Sender | null = null;

/** Tests: replace the signed client. null puts the real one back. */
export function _setFloorSender(s: Sender | null): void {
	sender = s;
}

async function send(permission: string, req: FloorWriteRequest, opts: { actor: FloorActorRef; queue?: boolean }) {
	if (sender) return sender(permission, req, opts);
	const { floorApi } = await import('./api-client');
	return floorApi(permission, req, opts);
}

/**
 * One Floor Write API call as the request's user. Returns the permission's result
 * (null when it was queued). Throws FloorWriteError when it is refused or not sent.
 */
export async function floorWrite<T = Record<string, any>>(permission: string, req: FloorWriteRequest, opts: { queue?: boolean } = {}): Promise<T | null> {
	const actor = currentFloorActor();
	if (!actor) throw new FloorWriteError(401, 'Sign In Again');
	// Dates and undefined as JSON would send them (the API checks the JSON).
	const data = JSON.parse(JSON.stringify(req.data ?? {}));
	const r = await send(permission, { ...(req.target ? { target: { id: req.target.id } } : {}), data }, { actor, queue: opts.queue });
	if (!r.ok) throw new FloorWriteError(r.status ?? 503, r.error);
	return 'queued' in r && r.queued ? null : ((r.result ?? null) as T | null);
}

/**
 * One more AuditLog row as the request's user (logs.appendAudit, queued when offline).
 * Never throws: the write it describes already happened (and the API audited that call).
 */
export async function floorAudit(row: { tableName: string; recordId?: string; action: string; details?: Record<string, unknown>; reason?: string }): Promise<void> {
	const recordId = row.recordId && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(row.recordId) ? row.recordId : undefined;
	const tableName = /^[a-z][a-z0-9_]{1,63}$/.test(row.tableName) ? row.tableName : 'robot_arm';
	const action = row.action.replace(/[^A-Za-z0-9_.:-]/g, '_').replace(/^[^A-Za-z]+/, '').slice(0, 100) || 'note';
	try {
		await floorWrite('logs.appendAudit', { data: { tableName, ...(recordId ? { recordId } : {}), action, ...(row.details ? { details: row.details } : {}), ...(row.reason ? { reason: row.reason.slice(0, 500) } : {}) } }, { queue: true });
	} catch (e) {
		console.warn(`[floor] audit ${action} not sent:`, e instanceof Error ? e.message : e);
	}
}

/** floorAudit for a row shaped like an AuditLog document (newData / oldData; _id, changedBy, changedAt are the cloud's), so a call site swaps only the writer. */
export async function floorAuditRow(row: { tableName: string; recordId?: string; action: string; newData?: unknown; oldData?: unknown; reason?: string; [other: string]: unknown }): Promise<void> {
	const obj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : v === undefined ? {} : { value: v });
	const details = { ...obj(row.newData), ...(row.oldData !== undefined ? { before: row.oldData } : {}) };
	await floorAudit({ tableName: row.tableName, recordId: row.recordId, action: row.action, details, reason: row.reason });
}

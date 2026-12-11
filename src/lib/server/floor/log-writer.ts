/**
 * The floor's log writes (Floor Write API Wave 2, 2026-12-11). On the floor
 * (floorEnabled()) a log row goes up through the signed API as the logged-in
 * user (logs.* permissions, queued when the internet is down) instead of being
 * written to Atlas. Off the floor every function here answers null at once and
 * the caller writes as it always has.
 *
 * Null also means "write it as today" on the floor when there is no user with a
 * session behind the write (a Pi's own POST, a background job): the API needs an
 * acting session, and none is invented. Those writes still reach Atlas and the
 * write guard lists them.
 *
 * Never throws: a log row must not fail the action it records. A refused or
 * failed call is one console line.
 */
import { generateId } from '$lib/server/db/utils';
import { currentArmActor } from '$lib/server/robot-arm-move-log';
import { floorEnabled } from './config';
import type { FloorApiActor, FloorApiResult } from './api-client';
import type { RobotArmSetLike } from '$lib/server/robot-arm-set';

type Doc = Record<string, any>;

/** Under the API's 64 KB body, with room for the envelope. */
export const MAX_BATCH_JSON = 56_000;
export const MAX_BATCH_ROWS = 200;
/** Heavy telemetry left off a single row too big to send (the row itself still goes). */
const HEAVY_FIELDS = ['frames', 'trace', 'inPlay', 'servoState', 'readings', 'detail', 'params'] as const;

/** The acting user of the request being handled, with its session id; null outside a logged-in request. */
export function floorLogActor(): FloorApiActor | null {
	const a = currentArmActor();
	if (!a?.user?._id || !a.user.username || !a.sessionId) return null;
	return { sessionId: a.sessionId, userId: a.user._id, username: a.user.username };
}

/** Dates to ISO strings, undefined dropped: what the API body carries. */
export const wire = <T>(v: T): Doc => JSON.parse(JSON.stringify(v));

/**
 * One logs.* call on the floor. Null: not the floor's to send (off the floor, or no
 * session behind it); the caller writes as today. Otherwise the API's answer.
 */
export async function floorLog(permission: string, req: { target?: { id: string }; data: unknown }): Promise<FloorApiResult | null> {
	if (!floorEnabled()) return null;
	const actor = floorLogActor();
	if (!actor) return null;
	try {
		const { floorApi } = await import('./api-client');
		const r = await floorApi(permission, req, { actor, queue: true });
		if (!r.ok) console.warn(`[floor log] ${permission} not sent: ${r.error}`);
		return r;
	} catch (e) {
		console.warn(`[floor log] ${permission} not sent:`, e instanceof Error ? e.message : e);
		return { ok: false, status: null, error: 'Not Sent' };
	}
}

/** A row small enough for one call: heavy telemetry dropped in order until it fits; null when it never does. */
export function fitRow(row: Doc, max = MAX_BATCH_JSON): Doc | null {
	let r = row;
	for (const f of HEAVY_FIELDS) {
		if (JSON.stringify(r).length <= max) return r;
		if (r[f] === undefined) continue;
		const { [f]: _drop, ...rest } = r;
		r = rest;
	}
	return JSON.stringify(r).length <= max ? r : null;
}

/** Rows in batches of at most MAX_BATCH_ROWS and MAX_BATCH_JSON characters. */
export function batchesOf(rows: Doc[], maxRows = MAX_BATCH_ROWS, maxJson = MAX_BATCH_JSON): Doc[][] {
	const out: Doc[][] = [];
	let cur: Doc[] = [];
	let size = 0;
	for (const r of rows) {
		const n = JSON.stringify(r).length + 1;
		if (cur.length && (cur.length >= maxRows || size + n > maxJson)) {
			out.push(cur);
			cur = [];
			size = 0;
		}
		cur.push(r);
		size += n;
	}
	if (cur.length) out.push(cur);
	return out;
}

/**
 * Movement Log rows on the floor (logs.appendMove). Each row gets its _id here,
 * once, so a queued resend inserts it once. Null: write as today. Otherwise how
 * many rows were handed to the API (sent or queued).
 */
export async function floorAppendMoves(rows: Doc[]): Promise<number | null> {
	if (!rows.length || !floorEnabled() || !floorLogActor()) return null;
	const ready: Doc[] = [];
	for (const raw of rows) {
		const row = fitRow(wire({ ...raw, _id: raw._id ?? generateId() }));
		if (row) ready.push(row);
		else console.warn('[floor log] a Movement Log row too large to send was left out');
	}
	let handed = 0;
	for (const batch of batchesOf(ready)) {
		const r = await floorLog('logs.appendMove', { data: { rows: batch } });
		if (r?.ok) handed += batch.length;
	}
	return handed;
}

/** A device_events row on the floor (logs.appendDeviceEvent), its _id and createdAt made here. Null: write as today. */
export async function floorDeviceEvent(row: Doc): Promise<FloorApiResult | null> {
	return floorLog('logs.appendDeviceEvent', { data: wire({ _id: generateId(), createdAt: new Date(), ...row }) });
}

/**
 * An AuditLog row on the floor (logs.appendAudit): newData goes as details, oldData
 * beside it when there is one. Null: write as today.
 */
export async function floorAudit(row: { tableName: string; recordId?: string | null; action: string; oldData?: unknown; newData?: Doc | null; reason?: string | null }): Promise<FloorApiResult | null> {
	const details = row.oldData === undefined ? (row.newData ?? undefined) : { ...(row.newData ?? {}), oldData: row.oldData };
	return floorLog('logs.appendAudit', {
		data: wire({ tableName: row.tableName, ...(row.recordId ? { recordId: row.recordId } : {}), action: row.action, ...(details ? { details } : {}), ...(row.reason ? { reason: row.reason } : {}) })
	});
}

/** A chute scan row on the floor (logs.appendChuteScan). Null: write as today. */
export async function floorChuteScan(row: Doc): Promise<FloorApiResult | null> {
	return floorLog('logs.appendChuteScan', { data: wire(row) });
}

/** At most this many failed scans one Close sends up (one call each). */
export const MAX_CLOSE = 500;

/**
 * Close on the floor: the failed scans the cloud's Close would dismiss are read,
 * then each is closed by id (logs.closeChuteWarning), and the summary audit row
 * goes up as logs.appendAudit. Returns how many were handed to the API.
 */
export async function floorCloseChuteWarning(user: { _id: string; username: string }, now: Date, set: RobotArmSetLike | null): Promise<number> {
	const [{ RobotArmChuteScan }, { andFilter, setRowFilter }] = await Promise.all([import('$lib/server/db/models'), import('$lib/server/robot-arm-set-logs')]);
	const rows = (await RobotArmChuteScan.find(andFilter({ ok: false, dismissedAt: null, at: { $lte: now } }, setRowFilter(set)))
		.select('_id')
		.limit(MAX_CLOSE)
		.lean()) as { _id: unknown }[];
	let closed = 0;
	for (const r of rows) {
		const res = await floorLog('logs.closeChuteWarning', { target: { id: String(r._id) }, data: {} });
		if (res?.ok) closed++;
	}
	await floorAudit({
		tableName: 'robot_arm_chute_scans',
		recordId: 'warning',
		action: 'robot_arm.chute_scan.close_warning',
		newData: { closed, userId: user._id, ...(set ? { setId: set._id } : {}) }
	});
	return closed;
}

/**
 * Floor write API permissions, group 'logs'. Only this group's own agent edits
 * this file; permissions/index.ts already includes it.
 *
 * logs.appendAudit is the worked example for every later permission:
 * a strict schema, writes only through ctx.helpers, a fixed _id taken from the
 * requestId (so a request sent twice inserts once), and a small result.
 *
 * Wave 2 (2026-12-11): the floor's log writers. Every one is queueable (a log row
 * is never worth failing the action it records) and append-only: a new row
 * carries a fixed _id the floor made once, so a queued resend inserts nothing
 * twice. The two exceptions are edits of one record by id, with history:
 * closeChuteWarning (Close on one failed chute scan) and appendOt2Sync (a run's
 * Movement Log read cursor, made on its first call, moved on later ones).
 *
 * Mixed columns (a move's frames, readings, detail; a change's old and new value;
 * a device event's eventData) are free-form telemetry in the model too: they are
 * taken as JSON values, bounded in size by the 64 KB body, not by shape.
 */
import { z } from 'zod';
import { AuditLog } from '../../db/models/audit-log';
import { RobotArmMove } from '../../db/models/robot-arm-move';
import { RobotArmChange } from '../../db/models/robot-arm-change';
import { DeviceEvent } from '../../db/models/device-event';
import { RobotArmChuteScan } from '../../db/models/robot-arm-chute-scan';
import { Ot2MoveSync } from '../../db/models/ot2-move-sync';
import { RobotLinkSample } from '../../db/models/robot-link-sample';
import { isArmHardware, isArmKey, isArmPage } from '$lib/robot-arm/change-labels';
import { definePermission, FloorApiError, type FloorPermission } from '../define';
import { RECORD_ID_RE } from '../helpers';

/** At most this much JSON in an appended row's details. */
const MAX_DETAILS = 16_384;

export const appendAudit = definePermission({
	name: 'logs.appendAudit',
	group: 'logs',
	queueable: true,
	rateLimit: { perMin: 120 },
	target: 'none',
	schema: z.strictObject({
		tableName: z.string().regex(/^[a-z][a-z0-9_]{1,63}$/),
		recordId: z.string().regex(RECORD_ID_RE).optional(),
		action: z.string().regex(/^[A-Za-z][A-Za-z0-9_.:-]{0,99}$/),
		details: z
			.record(z.string(), z.unknown())
			.refine((d) => JSON.stringify(d).length <= MAX_DETAILS, 'Details Too Large')
			.optional(),
		reason: z.string().max(500).optional()
	}),
	handler: async (ctx) => {
		const { tableName, recordId, action, details, reason } = ctx.data;
		return ctx.helpers.insertOne(AuditLog, {
			_id: `floor-api:${ctx.requestId}`,
			tableName,
			recordId,
			action,
			newData: details,
			changedAt: ctx.now,
			changedBy: ctx.actor.username,
			reason,
			// The AuditLog schema has no origin field; userAgent carries where the row came from.
			userAgent: `floor:${ctx.device.id}`
		});
	}
});

// ── shared pieces ───────────────────────────────────────────────────────────

/** A moment as the floor sends it: an ISO date-time (JSON has no dates). */
const isoDate = z.iso.datetime({ offset: true });
const id = z.string().regex(RECORD_ID_RE);
const text = (n: number) => z.string().max(n);
const opRef = z.strictObject({ _id: text(64).optional(), username: text(200).optional() });
const robotRef = z.strictObject({ _id: text(64).optional(), name: text(200).optional() });
const num = z.number();
const blob = z.json();
const SET_ID = text(64).regex(/^[A-Za-z0-9_-]+$/);

/** Batches: at most this many rows per call (append-only inserts, each its own fixed _id). */
export const MAX_BATCH_ROWS = 200;

const toDate = (v: string | null | undefined) => (v == null ? v : new Date(v));

type InsertResult = { id: string; inserted: boolean };
const summary = (rs: InsertResult[]) => ({ rows: rs.length, inserted: rs.filter((r) => r.inserted).length });

// ── logs.appendMove (robot_arm_moves) ─────────────────────────────────────────

export const moveRowSchema = z.strictObject({
	_id: id,
	setId: SET_ID.optional(),
	device: z.enum(['arm', 'ot2', 'link', 'gpio', 'video']).optional(),
	at: isoDate,
	endAt: isoDate.nullable().optional(),
	kind: text(64).min(1),
	servo: num.nullable().optional(),
	goal: num.nullable().optional(),
	delta: num.nullable().optional(),
	goals: blob.optional(),
	what: text(500).nullable().optional(),
	line: text(2000).min(1),
	ok: z.boolean(),
	error: text(2000).nullable().optional(),
	cancelled: z.boolean().optional(),
	durationMs: num.nullable().optional(),
	from: text(500).nullable().optional(),
	movedBy: opRef.nullable().optional(),
	robot: robotRef.nullable().optional(),
	runId: text(128).nullable().optional(),
	seq: num.nullable().optional(),
	commandId: text(128).nullable().optional(),
	intent: text(64).nullable().optional(),
	params: blob.optional(),
	clockOffsetMs: num.nullable().optional(),
	loopId: text(128).nullable().optional(),
	cart: num.nullable().optional(),
	readings: blob.optional(),
	moveId: text(128).nullable().optional(),
	frames: blob.optional(),
	frameCount: num.nullable().optional(),
	frameStats: blob.optional(),
	reqId: text(128).nullable().optional(),
	detail: blob.optional(),
	arrival: blob.optional(),
	servoState: blob.optional(),
	poseSave: blob.optional(),
	trace: blob.optional(),
	inPlay: blob.optional(),
	poseId: text(128).nullable().optional(),
	settledMs: num.nullable().optional()
});

/**
 * The ONE batch permission of the arm logs: up to 200 Movement Log rows per call.
 * Append-only, insert-only: every row carries its own fixed _id (made once on the
 * floor), each goes in through helpers.insertOne, and a row already there is left
 * as it is, so a resent batch inserts nothing twice. Nothing is updated or removed.
 */
export const appendMove = definePermission({
	name: 'logs.appendMove',
	group: 'logs',
	queueable: true,
	rateLimit: { perMin: 120 },
	target: 'none',
	schema: z.strictObject({ rows: z.array(moveRowSchema).min(1).max(MAX_BATCH_ROWS) }),
	handler: async (ctx) => {
		const seen = new Set<string>();
		const out: InsertResult[] = [];
		for (const row of ctx.data.rows) {
			if (seen.has(row._id)) throw new FloorApiError(400, 'Duplicate Row Id');
			seen.add(row._id);
			out.push(await ctx.helpers.insertOne(RobotArmMove, { ...row, at: new Date(row.at), ...(row.endAt !== undefined ? { endAt: toDate(row.endAt) } : {}) }));
		}
		return summary(out);
	}
});

// ── logs.appendChange (robot_arm_changes) ─────────────────────────────────────

export const appendChange = definePermission({
	name: 'logs.appendChange',
	group: 'logs',
	queueable: true,
	rateLimit: { perMin: 120 },
	target: 'none',
	schema: z.strictObject({
		_id: id,
		setId: SET_ID.optional(),
		at: isoDate,
		page: z.string().refine(isArmPage, 'Unknown Page'),
		hardware: z.string().refine(isArmHardware, 'Unknown Hardware'),
		key: z.string().max(120).refine(isArmKey, 'Bad Key'),
		target: text(200).nullable().optional(),
		oldValue: blob.optional(),
		newValue: blob.optional(),
		unit: text(32).nullable().optional(),
		source: z.enum(['ui', 'pi', 'code', 'hand', 'test']),
		line: text(2000).min(1),
		note: text(4000).nullable().optional(),
		details: blob.optional(),
		changedBy: opRef.nullable().optional()
	}),
	handler: async (ctx) => ctx.helpers.insertOne(RobotArmChange, { ...ctx.data, at: new Date(ctx.data.at) })
});

// ── logs.appendDeviceEvent (device_events) ────────────────────────────────────

/** Only the robot arm's own events (connection, thermal) come from the floor. */
export const DEVICE_EVENT_TYPE_RE = /^robot_arm\.[a-z][a-z0-9_.]{0,63}$/;

export const appendDeviceEvent = definePermission({
	name: 'logs.appendDeviceEvent',
	group: 'logs',
	queueable: true,
	rateLimit: { perMin: 60 },
	target: 'none',
	schema: z.strictObject({
		_id: id,
		deviceId: text(64).min(1),
		eventType: z.string().regex(DEVICE_EVENT_TYPE_RE),
		eventData: blob.optional(),
		success: z.boolean().optional(),
		errorMessage: text(1000).nullable().optional(),
		createdAt: isoDate
	}),
	handler: async (ctx) => ctx.helpers.insertOne(DeviceEvent, { ...ctx.data, createdAt: new Date(ctx.data.createdAt) })
});

// ── logs.appendChuteScan / logs.closeChuteWarning (robot_arm_chute_scans) ────

export const appendChuteScan = definePermission({
	name: 'logs.appendChuteScan',
	group: 'logs',
	queueable: true,
	rateLimit: { perMin: 120 },
	target: 'none',
	schema: z.strictObject({
		_id: id,
		setId: SET_ID.optional(),
		at: isoDate,
		ok: z.boolean(),
		code: text(200).nullable().optional(),
		label: z.boolean().optional(),
		error: text(1000).nullable().optional(),
		elapsedMs: num.nullable().optional(),
		delayMs: num.nullable().optional(),
		solenoid: text(64).nullable().optional(),
		pin: num.nullable().optional(),
		runId: text(128).nullable().optional(),
		title: text(200).nullable().optional(),
		host: text(200).nullable().optional(),
		piScanId: text(128).nullable().optional(),
		scannerMissing: z.boolean().optional()
	}),
	handler: async (ctx) => {
		// The Pi's own scan id is unique: a scan already stored under another _id is a resend (a read, not a write).
		if (ctx.data.piScanId && (await RobotArmChuteScan.exists({ piScanId: ctx.data.piScanId }))) return { id: ctx.data._id, inserted: false, duplicate: true };
		return ctx.helpers.insertOne(RobotArmChuteScan, { ...ctx.data, at: new Date(ctx.data.at) });
	}
});

/** Close on one failed chute scan (target: the scan's _id). The floor sends one per scan its Close covers. */
export const closeChuteWarning = definePermission({
	name: 'logs.closeChuteWarning',
	group: 'logs',
	queueable: true,
	rateLimit: { perMin: 600 },
	target: 'required',
	schema: z.strictObject({}),
	handler: async (ctx) => {
		const scanId = ctx.target!.id;
		const scan = await ctx.helpers.findById(RobotArmChuteScan, scanId, ['ok', 'dismissedAt']);
		if (!scan) throw new FloorApiError(404, 'Record Not Found');
		// Only a failed scan is a warning, and a closed one stays as it was closed.
		if (scan.ok !== false || scan.dismissedAt) return { id: scanId, changed: false };
		return ctx.helpers.updateById(RobotArmChuteScan, scanId, { dismissedAt: ctx.now, dismissedBy: { _id: ctx.actor.userId, username: ctx.actor.username } });
	}
});

// ── logs.appendOt2Sync (ot2_move_syncs) ──────────────────────────────────────

/** A run's Movement Log read cursor (target: the OT-2 run id). Made on the first call, then moved on, with history. */
export const appendOt2Sync = definePermission({
	name: 'logs.appendOt2Sync',
	group: 'logs',
	queueable: true,
	rateLimit: { perMin: 120 },
	target: 'required',
	schema: z.strictObject({
		robot: z.strictObject({ _id: text(64), name: text(200) }),
		cursor: z.number().int().min(0),
		done: z.boolean(),
		runStatus: text(64).nullable(),
		protocolName: text(500).nullable(),
		runCreatedAt: isoDate.nullable(),
		syncedAt: isoDate
	}),
	handler: async (ctx) => {
		const runId = ctx.target!.id;
		const d = ctx.data;
		const fields = { robot: d.robot, cursor: d.cursor, done: d.done, runStatus: d.runStatus, protocolName: d.protocolName, runCreatedAt: toDate(d.runCreatedAt), syncedAt: new Date(d.syncedAt) };
		if (!(await ctx.helpers.findById(Ot2MoveSync, runId, ['_id']))) {
			const r = await ctx.helpers.insertOne(Ot2MoveSync, { _id: runId, ...fields });
			return { id: runId, inserted: r.inserted, changed: r.inserted };
		}
		const r = await ctx.helpers.updateById(Ot2MoveSync, runId, { $set: fields });
		return { id: runId, inserted: false, changed: r.changed };
	}
});

// ── logs.appendLinkSamples (robot_link_samples) ──────────────────────────────

const opt = <T extends z.ZodType>(t: T) => t.nullable().optional();

export const linkSampleSchema = z.strictObject({
	_id: id,
	robotId: opt(text(64)),
	deviceId: opt(text(64)),
	at: isoDate,
	source: z.enum(['daemon', 'imac']),
	iface: z
		.strictObject({
			default: opt(text(32)),
			eth0: z.strictObject({ carrier: opt(z.boolean()), ip: opt(text(64)) }).optional(),
			wlan0: z.strictObject({ ip: opt(text(64)), rssi: opt(num), freq: opt(num) }).optional()
		})
		.optional(),
	tailscale: z.strictObject({ direct: opt(z.boolean()), relay: opt(text(64)), curAddr: opt(text(128)), handshakeAgeS: opt(num) }).optional(),
	bims: z.strictObject({ pollRttMs: opt(num), pollErrors: opt(num), hbErrors: opt(num), hbAgeAtReceiptMs: opt(num) }).optional(),
	worker: z.strictObject({ busyAgeS: opt(num), queueDepth: opt(num) }).optional(),
	daemon: z.strictObject({ version: opt(text(64)), sha256: opt(text(64)), uptimeS: opt(num), journalBacklog: opt(num) }).optional(),
	server: z.strictObject({ healthOk: opt(z.boolean()), engineOk: opt(z.boolean()) }).optional(),
	paths: z
		.array(
			z.strictObject({
				name: z.enum(['wifi', 'wired', 'tailnet']),
				ip: opt(text(64)),
				lossPct: opt(num),
				rttMs: opt(num),
				healthMs: opt(num),
				healthErr: opt(text(200))
			})
		)
		.max(8)
		.optional()
});

/** Link samples, batched like appendMove: up to 200 new rows, insert-only, each with its own fixed _id. */
export const appendLinkSamples = definePermission({
	name: 'logs.appendLinkSamples',
	group: 'logs',
	queueable: true,
	rateLimit: { perMin: 60 },
	target: 'none',
	schema: z.strictObject({ rows: z.array(linkSampleSchema).min(1).max(MAX_BATCH_ROWS) }),
	handler: async (ctx) => {
		const out: InsertResult[] = [];
		for (const row of ctx.data.rows) out.push(await ctx.helpers.insertOne(RobotLinkSample, { ...row, at: new Date(row.at) }));
		return summary(out);
	}
});

export const logs: FloorPermission[] = [appendAudit, appendMove, appendChange, appendDeviceEvent, appendChuteScan, closeChuteWarning, appendOt2Sync, appendLinkSamples];

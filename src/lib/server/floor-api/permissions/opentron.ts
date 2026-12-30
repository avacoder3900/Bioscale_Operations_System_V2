/**
 * Floor write API permissions, group 'opentron' (wave 2, 2026-12-11). Only this
 * group's own agent edits this file; permissions/index.ts already includes it.
 *
 * What the floor (the lab Mac) writes about the Opentrons. Commands to a robot on
 * the floor network go to it directly; these are the records, and the queue rows a
 * robot's own daemon reads from the cloud (scanner triggers, bridge jobs).
 *
 *   opentron.maintenanceRecord  a maintenance run opened / closed (AuditLog row)             queueable
 *   opentron.studioTipPickup    the Studio tip cursor after a pick-up                         queueable
 *   opentron.scannerTrigger     a test scan for the robot's scanner daemon                    NOT queueable (it starts a scan)
 *   opentron.deckScan           a deck_scan bridge job, or its expiry when nobody answered    NOT queueable (it moves the gantry)
 *   opentron.sweepRun           a scanner sweep: its record, its bridge job, its log           NOT queueable (it moves the gantry)
 *
 * Strict schemas all the way down; ids come from the request (`target`, or
 * `floor-api:<requestId>`) so a retry inserts once. The acting user is the signed
 * request's, never `data`.
 */
import { z } from 'zod';
import { AuditLog, OpentronsRobot, OpentronsScannerSweepRun, Ot2BridgeCommand, ScannerTrigger } from '../../db/models';
import { indexFromWell, wellFromIndex } from '../../opentrons/tip-cursor';
import { FloorApiError, definePermission, type FloorPermission } from '../define';
import { RECORD_ID_RE } from '../helpers';

const num = z.number().finite();
const int = z.number().int().min(0).max(100_000);
const iso = z.iso.datetime({ offset: true });
const text = (max: number) => z.string().max(max);
const recordId = z.string().regex(RECORD_ID_RE);
/** A bridge daemon's device id: ot2-<slot>-bridge. */
const bridgeDevice = z.string().regex(/^ot2-[a-z0-9]{2,8}-bridge$/);
const point = z.strictObject({ x: num, y: num, z: num });
const pipette = { pipetteMount: z.enum(['left', 'right']), pipetteName: text(64).nullable() };
const WELL_RE = /^[A-H](?:[1-9]|1[0-2])$/;

// ── opentron.maintenanceRecord ──────────────────────────────────────────────

export const maintenanceRecord = definePermission({
	name: 'opentron.maintenanceRecord',
	group: 'opentron',
	queueable: true,
	rateLimit: { perMin: 60 },
	target: 'required',
	schema: z.strictObject({
		event: z.enum(['maintenance_run_open', 'maintenance_run_close']),
		runId: text(128).min(1),
		pipetteId: text(128).optional(),
		pipetteName: text(64).optional(),
		mount: text(10).optional(),
		line: z.enum(['queue', 'tailnet']),
		at: iso
	}),
	handler: async (ctx) => {
		const { event, at, ...newData } = ctx.data;
		return ctx.helpers.insertOne(AuditLog, {
			_id: `floor-api:${ctx.requestId}`,
			tableName: 'opentrons_robots',
			recordId: ctx.target!.id,
			action: event,
			newData,
			changedAt: new Date(at),
			changedBy: ctx.actor.username,
			userAgent: `floor:${ctx.device.id}`
		});
	}
});

// ── opentron.studioTipPickup ────────────────────────────────────────────────

export const studioTipPickup = definePermission({
	name: 'opentron.studioTipPickup',
	group: 'opentron',
	queueable: true,
	rateLimit: { perMin: 60 },
	target: 'required',
	schema: z.strictObject({ profile: z.enum(['wax', 'reagent']), well: z.string().regex(WELL_RE), at: iso }),
	handler: async (ctx) => {
		const { profile, well, at } = ctx.data;
		const robot = await ctx.helpers.findById(OpentronsRobot, ctx.target!.id, ['studioTip']);
		if (!robot) throw new FloorApiError(404, 'Record Not Found');
		const i = indexFromWell(well);
		const next = i == null ? 0 : (i + 1) % 96;
		// A hand-set next tip stays hand-set through Studio pick-ups (tip-cursor.ts recordStudioTipPickup).
		const manual = robot.studioTip?.[profile]?.manual === true;
		await ctx.helpers.updateById(OpentronsRobot, ctx.target!.id, { $set: { [`studioTip.${profile}`]: { index: next, at: new Date(at), lastWell: well, ...(manual ? { manual: true } : {}) } } });
		return { nextTipWell: wellFromIndex(next) };
	}
});

// ── opentron.scannerTrigger ─────────────────────────────────────────────────

export const scannerTrigger = definePermission({
	name: 'opentron.scannerTrigger',
	group: 'opentron',
	queueable: false,
	rateLimit: { perMin: 30 },
	target: 'none',
	schema: z.strictObject({
		deviceId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/),
		source: z.enum(['test', 'wax_filling', 'reagent_filling', 'manual']),
		contextRef: text(200).optional()
	}),
	handler: async (ctx) => {
		const _id = `floor-api:${ctx.requestId}`;
		await ctx.helpers.insertOne(ScannerTrigger, {
			_id,
			deviceId: ctx.data.deviceId,
			source: ctx.data.source,
			...(ctx.data.contextRef ? { contextRef: ctx.data.contextRef } : {}),
			requestedBy: ctx.actor.userId,
			requestedByUsername: ctx.actor.username,
			requestedAt: ctx.now,
			consumedAt: null
		});
		return { triggerId: _id };
	}
});

// ── opentron.deckScan ───────────────────────────────────────────────────────

export const DECK_SCAN_TTL_MS = 60_000;

export const deckScan = definePermission({
	name: 'opentron.deckScan',
	group: 'opentron',
	queueable: false,
	rateLimit: { perMin: 30 },
	target: 'required',
	schema: z
		.strictObject({
			/** Queue the deck_scan job; target.id is the new command's id. */
			enqueue: z
				.strictObject({
					robotId: recordId,
					deviceId: bridgeDevice,
					payload: z.strictObject({ position: point, ...pipette, scanTimeoutS: num })
				})
				.optional(),
			/** Nobody answered in time: target.id's job is expired so a dead daemon never runs it later. */
			expire: z.strictObject({ reason: text(200) }).optional()
		})
		.refine((d) => (d.enqueue ? 1 : 0) + (d.expire ? 1 : 0) === 1, 'Enqueue Or Expire'),
	handler: async (ctx) => {
		const id = ctx.target!.id;
		if (ctx.data.enqueue) {
			const e = ctx.data.enqueue;
			return ctx.helpers.insertOne(Ot2BridgeCommand, {
				_id: id,
				robotId: e.robotId,
				deviceId: e.deviceId,
				kind: 'deck_scan',
				payload: e.payload,
				ttlMs: DECK_SCAN_TTL_MS,
				requestedBy: ctx.actor.username,
				createdAt: ctx.now
			});
		}
		const cmd = await ctx.helpers.findById(Ot2BridgeCommand, id, ['kind', 'status']);
		if (!cmd) throw new FloorApiError(404, 'Record Not Found');
		if (cmd.kind !== 'deck_scan') throw new FloorApiError(409, 'Not A Deck Scan');
		if (cmd.status !== 'pending' && cmd.status !== 'claimed') return { id, changed: false, status: cmd.status };
		return ctx.helpers.updateById(Ot2BridgeCommand, id, { $set: { status: 'expired', error: ctx.data.expire!.reason, completedAt: ctx.now } });
	}
});

// ── opentron.sweepRun ───────────────────────────────────────────────────────

/** The route's own value (api/scanner/sweep SWEEP_COMMAND_TTL_MS). */
export const SWEEP_COMMAND_TTL_MS = 120_000;

const logLine = z.strictObject({ level: z.enum(['info', 'warn', 'error']), message: text(1000).min(1) });

export const sweepRun = definePermission({
	name: 'opentron.sweepRun',
	group: 'opentron',
	queueable: false,
	rateLimit: { perMin: 60 },
	target: 'required',
	schema: z
		.strictObject({
			/** The sweep record (target.id), status running, with its first log line. */
			create: z
				.strictObject({
					robotId: recordId,
					robotName: text(100).nullable(),
					positionSetId: recordId,
					positionSetTitle: text(200).nullable(),
					deviceId: text(64).min(1),
					source: z.enum(['wax_filling', 'reagent_filling', 'manual', 'test']),
					contextRef: text(200).nullable(),
					slotsTotal: int,
					line: z.literal('tailnet').optional(),
					bridgeJobId: recordId.optional(),
					log: logLine
				})
				.optional(),
			/** The sweep's one bridge job (target.id is the command's id). */
			command: z
				.strictObject({
					robotId: recordId,
					deviceId: bridgeDevice,
					payload: z.strictObject({
						sweepRunId: recordId,
						positions: z.array(z.strictObject({ slotIndex: int, x: num, y: num, z: num })).min(1).max(200),
						...pipette,
						scanTimeoutS: num,
						retryOnce: z.boolean(),
						liftBeforeMove: z.boolean()
					})
				})
				.optional(),
			/** One more log line on the sweep (target.id). */
			log: logLine.optional(),
			/** The sweep ended without running: a stale one cleared, or its job could not be queued. */
			errored: z.strictObject({ reason: text(500) }).optional()
		})
		.refine((d) => ['create', 'command', 'log', 'errored'].filter((k) => (d as Record<string, unknown>)[k] !== undefined).length === 1, 'One Change'),
	handler: async (ctx) => {
		const id = ctx.target!.id;
		const d = ctx.data;
		const line = (l: z.infer<typeof logLine>) => ({ ts: ctx.now, level: l.level, message: l.message });
		if (d.create) {
			const { log, ...c } = d.create;
			return ctx.helpers.insertOne(OpentronsScannerSweepRun, {
				_id: id,
				...c,
				slotsDone: 0,
				status: 'running',
				startedAt: ctx.now,
				log: [line(log)],
				requestedBy: ctx.actor.userId,
				requestedByUsername: ctx.actor.username
			});
		}
		if (d.command) {
			const run = await ctx.helpers.findById(OpentronsScannerSweepRun, d.command.payload.sweepRunId, ['robotId', 'status']);
			if (!run) throw new FloorApiError(404, 'Sweep Not Found');
			if (run.robotId !== d.command.robotId) throw new FloorApiError(409, 'Sweep Is For Another Robot');
			if (run.status !== 'running') throw new FloorApiError(409, 'Sweep Not Running');
			return ctx.helpers.insertOne(Ot2BridgeCommand, {
				_id: id,
				robotId: d.command.robotId,
				deviceId: d.command.deviceId,
				kind: 'sweep',
				payload: d.command.payload,
				ttlMs: SWEEP_COMMAND_TTL_MS,
				requestedBy: ctx.actor.username,
				createdAt: ctx.now
			});
		}
		if (d.log) return ctx.helpers.updateById(OpentronsScannerSweepRun, id, { $push: { log: line(d.log) } });
		const run = await ctx.helpers.findById(OpentronsScannerSweepRun, id, ['status']);
		if (!run) throw new FloorApiError(404, 'Record Not Found');
		if (run.status !== 'running' && run.status !== 'paused') return { id, changed: false, status: run.status };
		const reason = d.errored!.reason;
		return ctx.helpers.updateById(OpentronsScannerSweepRun, id, {
			$set: { status: 'errored', completedAt: ctx.now, abortReason: reason },
			$push: { log: { ts: ctx.now, level: 'error', message: reason } }
		});
	}
});

export const opentron: FloorPermission[] = [maintenanceRecord, studioTipPickup, scannerTrigger, deckScan, sweepRun];

/**
 * Floor write API permissions, group 'motion' (wave 2, 2026-12-11). Only this
 * group's own agent edits this file; permissions/index.ts already includes it.
 *
 * What the floor (the lab Mac) records about robot arm moves. The moves themselves
 * never pass through here: the Mac drives the Pi on the floor network.
 *
 *   motion.lastPlayed       lastPlay on one pose / move set / sequence: played, then settled   queueable
 *   motion.homeCheck        a tag calibration's lastCheck, or its Return Home stop flag          queueable
 *   motion.poseCheck        a pose calibration's lastCheck                                       queueable
 *   motion.verifiedRun      a verified run: made, a chunk started / ended, its cursor moved      NOT queueable (it gates the next move)
 *   motion.verifiedRunEnd   a verified run ended (passed, failed, stopped, error)                queueable
 *   motion.floorHeartbeat   the floor is alive (every 30 s): off the floor, robotControl 'floor'  NOT queueable (a late
 *                           refuses moves only while this is under 90 s old                         heartbeat means nothing)
 *
 * Every schema is strict all the way down. Times the floor saw come as ISO strings
 * in `data`, so a call sent later from the outbox keeps the time it happened.
 * The acting user (`by`, `startedBy`) is always the signed request's, never `data`.
 */
import { z } from 'zod';
import { FloorLiveness, RobotArmMoveSet, RobotArmPose, RobotArmPoseCalibration, RobotArmSequence, RobotArmTagCalibration, RobotArmVerifiedRun } from '../../db/models';
import { FloorApiError, definePermission, type FloorApiCtx, type FloorPermission } from '../define';
import { RECORD_ID_RE, type ModelLike } from '../helpers';
import { FLOOR_HEARTBEAT_MS, FLOOR_LIVENESS_TTL_MS, MAX_SNAPSHOT_CHARS } from '../../floor/motion-limits';

const num = z.number().finite();
const int = z.number().int().min(0).max(100_000);
const iso = z.iso.datetime({ offset: true });
const text = (max: number) => z.string().max(max);
const recordId = z.string().regex(RECORD_ID_RE);
/** Servo ids or joint names as keys: `{ "1": 12, "2": -3 }`. */
const perJoint = z.record(z.string().regex(/^[A-Za-z0-9_]{1,24}$/), num.nullable()).refine((r) => Object.keys(r).length <= 12, 'Too Many Joints');

const by = (ctx: FloorApiCtx<unknown>) => ({ _id: ctx.actor.userId, username: ctx.actor.username });
const exactlyOne = (d: Record<string, unknown>, keys: string[]) => keys.filter((k) => d[k] !== undefined).length === 1;

/** A tag the camera checked. `role` only where the record keeps it (verified runs). */
const markerFields = {
	markerId: text(64).nullable().optional(),
	tagId: num.nullable().optional(),
	name: text(100).nullable().optional(),
	status: text(32).nullable().optional(),
	offMm: num.nullable().optional(),
	offDeg: num.nullable().optional(),
	offTiltDeg: num.nullable().optional(),
	ambiguous: z.boolean().nullable().optional()
};
const marker = z.strictObject(markerFields);
const markerWithRole = z.strictObject({ ...markerFields, role: text(32).nullable().optional() });
const tolerances = z.strictObject({ positionMm: num.nullable().optional(), angleDeg: num.nullable().optional(), steps: num.nullable().optional() });

// ── motion.lastPlayed ───────────────────────────────────────────────────────

export const PLAY_MODELS: Record<'move_set' | 'sequence' | 'pose', ModelLike> = { move_set: RobotArmMoveSet, sequence: RobotArmSequence, pose: RobotArmPose };

export const lastPlayed = definePermission({
	name: 'motion.lastPlayed',
	group: 'motion',
	queueable: true,
	rateLimit: { perMin: 120 },
	target: 'required',
	schema: z
		.strictObject({
			kind: z.enum(['move_set', 'sequence', 'pose']),
			/** A play started: the new lastPlay, settledAt cleared. */
			played: z
				.strictObject({
					at: iso,
					runId: text(128),
					durationS: num,
					end: z.strictObject({ poseId: text(64), target: z.array(num).max(12) })
				})
				.optional(),
			/** The play has been reported (afterPlay): claimed once, only for that run. */
			settled: z.strictObject({ runId: text(128), at: iso }).optional()
		})
		.refine((d) => exactlyOne(d, ['played', 'settled']), 'Played Or Settled'),
	handler: async (ctx) => {
		const model = PLAY_MODELS[ctx.data.kind];
		const id = ctx.target!.id;
		if (ctx.data.played) {
			const p = ctx.data.played;
			return ctx.helpers.updateById(model, id, { $set: { lastPlay: { at: new Date(p.at), by: by(ctx), runId: p.runId, durationS: p.durationS, end: p.end, settledAt: null } } });
		}
		const s = ctx.data.settled!;
		const doc = await ctx.helpers.findById(model, id, ['lastPlay']);
		if (!doc) throw new FloorApiError(404, 'Record Not Found');
		if (doc.lastPlay?.runId !== s.runId || doc.lastPlay?.settledAt) return { id, claimed: false };
		await ctx.helpers.updateById(model, id, { $set: { 'lastPlay.settledAt': new Date(s.at) } });
		return { id, claimed: true };
	}
});

// ── motion.homeCheck ────────────────────────────────────────────────────────

export const homeCheck = definePermission({
	name: 'motion.homeCheck',
	group: 'motion',
	queueable: true,
	rateLimit: { perMin: 60 },
	target: 'required',
	schema: z
		.strictObject({
			/** A Check Home / Return Home / agent check result. */
			lastCheck: z
				.strictObject({
					at: iso,
					kind: z.enum(['check', 'return', 'agent']),
					verdict: text(64),
					visionVerdict: text(64).nullable(),
					residualMax: num.nullable(),
					cameraShiftMm: num.nullable(),
					markers: z.array(marker).max(50),
					strained: z
						.array(z.strictObject({ sid: num, load: num.nullable(), temperatureC: num.nullable(), reason: z.enum(['high_load', 'hot']) }))
						.max(12)
				})
				.optional(),
			/** Stop of a Return Home loop: the run id it stops. */
			stopRunId: text(64).min(1).optional()
		})
		.refine((d) => exactlyOne(d, ['lastCheck', 'stopRunId']), 'Last Check Or Stop'),
	handler: async (ctx) => {
		const id = ctx.target!.id;
		if (ctx.data.stopRunId) return ctx.helpers.updateById(RobotArmTagCalibration, id, { $set: { homeStopRunId: ctx.data.stopRunId } });
		const c = ctx.data.lastCheck!;
		return ctx.helpers.updateById(RobotArmTagCalibration, id, { $set: { lastCheck: { ...c, at: new Date(c.at), by: by(ctx) } } });
	}
});

// ── motion.poseCheck ────────────────────────────────────────────────────────

export const poseCheck = definePermission({
	name: 'motion.poseCheck',
	group: 'motion',
	queueable: true,
	rateLimit: { perMin: 60 },
	target: 'required',
	schema: z.strictObject({
		lastCheck: z.strictObject({
			at: iso,
			kind: z.enum(['check', 'run']),
			verdict: text(64),
			visionVerdict: text(64).nullable(),
			residualMax: num.nullable(),
			residuals: perJoint.optional(),
			cameraShiftMm: num.nullable(),
			markers: z.array(marker).max(50),
			runId: recordId.nullable()
		})
	}),
	handler: async (ctx) => {
		const c = ctx.data.lastCheck;
		return ctx.helpers.updateById(RobotArmPoseCalibration, ctx.target!.id, { $set: { lastCheck: { ...c, at: new Date(c.at), by: by(ctx) } } });
	}
});

// ── motion.verifiedRun / motion.verifiedRunEnd ──────────────────────────────

export { MAX_SNAPSHOT_CHARS };

const step = z.strictObject({
	index: int,
	poseId: text(64),
	name: text(200),
	positions: z.array(num).max(12),
	target: z.array(num).max(12).optional(),
	holdS: num,
	durationS: num,
	easing: text(32),
	settle: z.boolean().optional(),
	verify: z.boolean(),
	calibrationId: recordId.nullable(),
	tolerances: tolerances.nullable(),
	fire: z.strictObject({ solenoid: text(32), pulseMs: num, scan: z.boolean().optional(), scanDelayMs: num.optional() }).optional()
});

const result = z.strictObject({
	step: int,
	at: iso,
	verdict: text(64),
	passed: z.boolean(),
	residuals: perJoint.optional(),
	residualMax: num.nullable(),
	visionVerdict: text(64).nullable(),
	cameraShiftMm: num.nullable(),
	markers: z.array(markerWithRole).max(50),
	tolerances: tolerances.nullable(),
	snapshotDataUrl: z.string().max(MAX_SNAPSHOT_CHARS).regex(/^data:image\/(jpeg|png);base64,[A-Za-z0-9+/=]*$/).nullable(),
	message: text(2000),
	warnings: z.array(text(500)).max(30),
	elapsedMs: num.nullable()
});

const phase = z.enum(['play', 'playing', 'verify']);

const toResult = (r: z.infer<typeof result>) => ({ ...r, at: new Date(r.at) });

export const verifiedRun = definePermission({
	name: 'motion.verifiedRun',
	group: 'motion',
	queueable: false,
	rateLimit: { perMin: 240 },
	target: 'required',
	schema: z
		.strictObject({
			/** The run is made (Start). Alone in its call. */
			create: z
				.strictObject({
					setId: recordId.optional(),
					kind: z.enum(['move_set', 'sequence', 'pose']),
					sourceId: recordId,
					name: text(200),
					cameraName: text(100),
					startedAt: iso,
					rateHz: num,
					steps: z.array(step).min(1).max(200),
					chunks: z.array(z.strictObject({ from: int, to: int, verifyStep: int.nullable() })).min(1).max(200)
				})
				.optional(),
			/** A chunk's replay started on the Pi: cursor → playing. */
			playStarted: z
				.strictObject({ chunk: int, runId: text(128), startedAt: iso, durationS: num, leadInS: num, frames: int, warnings: z.array(text(500)).max(30) })
				.optional(),
			/** The Pi no longer reports that replay. */
			playEnded: z.strictObject({ runId: text(128), at: iso }).optional(),
			phase: phase.optional(),
			cursor: z.strictObject({ chunk: int, phase }).optional(),
			/** A verified step's check, kept with the run. */
			result: result.optional()
		})
		.refine((d) => (d.create ? Object.keys(d).length === 1 : Object.keys(d).length > 0), 'Create Alone')
		.refine((d) => [d.playStarted, d.phase, d.cursor].filter((v) => v !== undefined).length <= 1, 'One Cursor Change'),
	handler: async (ctx) => {
		const id = ctx.target!.id;
		const d = ctx.data;
		if (d.create) {
			const c = d.create;
			return ctx.helpers.insertOne(RobotArmVerifiedRun, {
				_id: id,
				...(c.setId ? { setId: c.setId } : {}),
				kind: c.kind,
				sourceId: c.sourceId,
				name: c.name,
				cameraName: c.cameraName,
				status: 'running',
				startedAt: new Date(c.startedAt),
				startedBy: by(ctx),
				rateHz: c.rateHz,
				steps: c.steps,
				chunks: c.chunks,
				cursor: { chunk: 0, phase: 'play' },
				plays: [],
				results: [],
				failure: null,
				warnings: []
			});
		}
		const doc = await ctx.helpers.findById(RobotArmVerifiedRun, id, ['status', 'plays']);
		if (!doc) throw new FloorApiError(404, 'Record Not Found');
		// The run ended meanwhile (Stop): nothing more is written to it, as the {status:'running'} filter did.
		if (doc.status !== 'running') return { id, changed: false, status: doc.status };
		const $set: Record<string, unknown> = {};
		const $push: Record<string, unknown> = {};
		if (d.playStarted) {
			const p = d.playStarted;
			$set['cursor.phase'] = 'playing';
			$push.plays = { chunk: p.chunk, runId: p.runId, startedAt: new Date(p.startedAt), durationS: p.durationS, leadInS: p.leadInS, frames: p.frames, endedAt: null };
			if (p.warnings.length) $push.warnings = { $each: p.warnings };
		}
		if (d.playEnded) {
			const i = ((doc.plays ?? []) as { runId?: string }[]).findIndex((p) => p.runId === d.playEnded!.runId);
			if (i >= 0) $set[`plays.${i}.endedAt`] = new Date(d.playEnded.at);
		}
		if (d.phase) $set['cursor.phase'] = d.phase;
		if (d.cursor) $set.cursor = d.cursor;
		if (d.result) $push.results = toResult(d.result);
		const update = { ...(Object.keys($set).length ? { $set } : {}), ...(Object.keys($push).length ? { $push } : {}) };
		if (!Object.keys(update).length) return { id, changed: false };
		return ctx.helpers.updateById(RobotArmVerifiedRun, id, update);
	}
});

export const verifiedRunEnd = definePermission({
	name: 'motion.verifiedRunEnd',
	group: 'motion',
	queueable: true,
	rateLimit: { perMin: 60 },
	target: 'required',
	schema: z.strictObject({
		status: z.enum(['passed', 'failed', 'stopped', 'error']),
		at: iso,
		error: text(2000).nullable().optional(),
		failure: z.strictObject({ step: int, verdict: text(64), message: text(2000) }).optional(),
		/** The last step's check, when the run ends on it. */
		result: result.optional()
	}),
	handler: async (ctx) => {
		const id = ctx.target!.id;
		const d = ctx.data;
		const doc = await ctx.helpers.findById(RobotArmVerifiedRun, id, ['status']);
		if (!doc) throw new FloorApiError(404, 'Record Not Found');
		if (doc.status !== 'running') return { id, changed: false, status: doc.status };
		const $set: Record<string, unknown> = { status: d.status, endedAt: new Date(d.at), 'cursor.phase': 'done' };
		if (d.error !== undefined) $set.error = d.error;
		if (d.failure) $set.failure = d.failure;
		return ctx.helpers.updateById(RobotArmVerifiedRun, id, { $set, ...(d.result ? { $push: { results: toResult(d.result) } } : {}) });
	}
});

// ── motion.floorHeartbeat ───────────────────────────────────────────────────

/**
 * One row per device per 30 s slot, insert only (floor_liveness). The time stored is
 * the cloud's (ctx.now), so a floor clock that is off cannot keep the floor "alive".
 * A second heartbeat in the same slot changes nothing.
 * audit: false (wave 3): the floor_liveness row is the record; a per-call AuditLog row
 * every 30 s (about 2,900 a day) said nothing more. Signature, nonce and rate checks stay.
 */
export const floorHeartbeat = definePermission({
	name: 'motion.floorHeartbeat',
	group: 'motion',
	queueable: false,
	rateLimit: { perMin: 4 },
	target: 'none',
	audit: false,
	schema: z.strictObject({ at: iso }),
	handler: async (ctx) => {
		const slot = Math.floor(ctx.now.getTime() / FLOOR_HEARTBEAT_MS);
		const r = await ctx.helpers.insertOne(FloorLiveness, {
			_id: `${ctx.device.id}:${slot}`,
			deviceId: ctx.device.id,
			at: ctx.now,
			expiresAt: new Date(ctx.now.getTime() + FLOOR_LIVENESS_TTL_MS)
		});
		return { at: ctx.now.toISOString(), inserted: r.inserted };
	}
});

export const motion: FloorPermission[] = [lastPlayed, homeCheck, poseCheck, verifiedRun, verifiedRunEnd, floorHeartbeat];

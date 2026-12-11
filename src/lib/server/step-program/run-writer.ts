/**
 * Where a step run's writes go (Floor Write API Wave 2, 2026-12-11).
 *
 * The cloud's Start, Control, Recover and end code takes a RunWriter, so the
 * same logic serves two callers:
 *
 *   cloudRunWriter      the cloud's own pages: every write exactly as before
 *                       (Model.create, updateOne by id, claimArmMotion, AuditLog)
 *   apiRunWriter        a Floor Write API permission (runs.*): every write through
 *                       ctx.helpers, one record by id, inside the request's
 *                       transaction; a refusal anywhere rolls the whole call back
 *
 * Only writes go through the writer. Reads stay the callers' own, except
 * `find`, which reads inside the API's transaction (a record this call changed).
 */
import * as db from '$lib/server/db';
import { ArmMotionBusy, releaseArmMotion } from '$lib/server/robot-arm-motion';
import { setKeysFor, type RobotArmSetLike } from '$lib/server/robot-arm-set';
import type { FloorApiHelpers, ModelLike } from '$lib/server/floor-api/helpers';
import { audit, type User } from './common';
import { LEASE_TTL_MS, claimRunLease, leaseOwner } from './runs';

type Doc = Record<string, any>;

/** The models a run write may touch (by name; looked up when used, so a test's db mock needs only the ones it uses). */
export const RUN_MODEL_NAMES = ['StepProgram', 'StepProgramRun', 'WaxFillingRun', 'ReagentBatchRecord', 'OpentronsRobot'] as const;
export type RunModelName = (typeof RUN_MODEL_NAMES)[number];
const model = (name: RunModelName): any => (db as Record<string, unknown>)[name];

export interface RunWriter {
	/** True for the API writer: one transaction, so a failure leaves nothing to clean up. */
	readonly transactional: boolean;
	/** The time the writes carry (the API request's time; the clock on the cloud). */
	now(): Date;
	/** Reads one record by id (inside the API's transaction; a plain read on the cloud). */
	find(model: RunModelName, id: string): Promise<Doc | null>;
	/** Adds one record with its fixed `_id`. */
	insert(model: RunModelName, doc: Doc): Promise<void>;
	/**
	 * Changes one record by id. `looseFields`: the cloud writes with strict off (fields the
	 * schema did not declare once); the API writer always checks against the schema.
	 */
	update(model: RunModelName, id: string, update: Doc, opts?: { looseFields?: boolean }): Promise<void>;
	/** One AuditLog row as `user` (the step-program pattern: newData carries userId). */
	audit(user: User, action: string, tableName: string, recordId: string, newData: Record<string, unknown>): Promise<void>;
	/** Take or renew a run's arm motion lease (the robot's Set). Throws ArmMotionBusy while someone else holds it. */
	claimRunLease(runId: string, username: string | null, set: RobotArmSetLike | null): Promise<void>;
	/** Give the lease back now (only when `owner` still holds it). */
	releaseLease(owner: string, set: RobotArmSetLike | null): Promise<void>;
}

/** The cloud's writes, exactly as the step-program code made them before the writer. */
export const cloudRunWriter: RunWriter = {
	transactional: false,
	now: () => new Date(),
	async find(m, id) {
		return ((await model(m).findById(id).lean()) as Doc | null) ?? null;
	},
	async insert(m, doc) {
		await model(m).create(doc);
	},
	async update(m, id, update, opts) {
		await model(m).updateOne({ _id: id }, update, opts?.looseFields ? { strict: false } : undefined);
	},
	audit,
	async claimRunLease(runId, username, set) {
		await claimRunLease(runId, username, undefined, set);
	},
	async releaseLease(owner, set) {
		await releaseArmMotion(owner, 0, set);
	}
};

/**
 * A Floor Write API permission's writes: ctx.helpers only. `now` is the request's
 * time. The lease is read and written in the transaction, so two claims at once
 * collide there (a write conflict aborts one) instead of in an upsert filter.
 */
export function apiRunWriter(helpers: FloorApiHelpers, now: Date): RunWriter {
	const m = (name: RunModelName) => model(name) as ModelLike;
	const lease = () => db.RobotArmMotion as unknown as ModelLike;
	return {
		transactional: true,
		now: () => now,
		find: (model, id) => helpers.findById(m(model), id),
		async insert(model, doc) {
			const r = await helpers.insertOne(m(model), doc);
			if (!r.inserted) throw new Error(`run writer: ${model} ${doc._id} already there`);
		},
		async update(model, id, update) {
			await helpers.updateById(m(model), id, update);
		},
		async audit(user, action, tableName, recordId, newData) {
			await helpers.audit(action, { tableName, recordId, newData: { ...newData, userId: user._id } });
		},
		async claimRunLease(runId, username, set) {
			const id = (await setKeysFor(set)).leaseId;
			const owner = leaseOwner(runId);
			const row = await helpers.findById(lease(), id);
			if (row && row.owner !== owner && new Date(row.until).getTime() > now.getTime()) {
				throw new ArmMotionBusy({ label: String(row.label ?? 'another move'), username: row.username ?? null });
			}
			const fields = { owner, label: 'Step Program Run', username: username ?? null, claimedAt: now, until: new Date(now.getTime() + LEASE_TTL_MS) };
			if (row) await helpers.updateById(lease(), id, { $set: fields });
			else await helpers.insertOne(lease(), { _id: id, ...fields });
		},
		async releaseLease(owner, set) {
			const id = (await setKeysFor(set)).leaseId;
			const row = await helpers.findById(lease(), id);
			if (row?.owner === owner) await helpers.updateById(lease(), id, { $set: { until: now } });
		}
	};
}

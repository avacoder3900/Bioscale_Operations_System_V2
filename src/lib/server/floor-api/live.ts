/**
 * The floor write API's live dependencies (Mongo, sessions, the registry). The
 * route uses floorApiHandler(); tests build createFloorApiHandler with fakes.
 */
import mongoose from 'mongoose';
import { connectDB, User, AuditLog } from '$lib/server/db';
import { validateSessionId } from '$lib/server/auth';
import { createFloorApiHandler, type FloorApiDeps, type FloorDeviceRow, type StoredRequest } from './handle';
import { FloorApiHistory, FloorApiNonce, FloorApiRate, FloorApiRequest, FloorDevice } from './models';
import { getPermission } from './registry';
import type { ModelLike } from './helpers';

/** Old rows are swept now and then until the TTL indexes exist (scripts/ensure-indexes.ts --apply). */
function sweepSometimes(model: mongoose.Model<any>): void {
	if (Math.random() < 0.02) void model.deleteMany({ expiresAt: { $lt: new Date() } }).catch(() => {});
}

const isDup = (e: unknown) => (e as { code?: number })?.code === 11000;

export const liveFloorApiDeps: FloorApiDeps = {
	async getDevice(id) {
		await connectDB();
		return (await FloorDevice.findById(id).lean()) as FloorDeviceRow | null;
	},
	async takeNonce(key, expiresAt) {
		await connectDB();
		sweepSometimes(FloorApiNonce);
		try {
			await FloorApiNonce.create({ _id: key, expiresAt });
			return true;
		} catch (e) {
			if (isDup(e)) return false;
			throw e;
		}
	},
	async counter(key, expiresAt) {
		await connectDB();
		sweepSometimes(FloorApiRate);
		const bump = () => FloorApiRate.findOneAndUpdate({ _id: key }, { $inc: { count: 1 }, $setOnInsert: { expiresAt } }, { upsert: true, returnDocument: 'after', lean: true });
		let doc: { count?: number } | null;
		try {
			doc = (await bump()) as { count?: number } | null;
		} catch (e) {
			if (!isDup(e)) throw e;
			doc = (await bump()) as { count?: number } | null;
		}
		return doc?.count ?? 1;
	},
	validateSession: (sessionId) => validateSessionId(sessionId),
	async findUser(userId) {
		await connectDB();
		const u = (await User.findById(userId).select('username').lean()) as { _id: string; username: string } | null;
		return u ? { _id: String(u._id), username: String(u.username) } : null;
	},
	async findRequest(requestId) {
		await connectDB();
		sweepSometimes(FloorApiRequest);
		return (await FloorApiRequest.findById(requestId).lean()) as StoredRequest | null;
	},
	async transaction(fn) {
		await connectDB();
		const session = await mongoose.startSession();
		try {
			let out: Awaited<ReturnType<typeof fn>> | undefined;
			await session.withTransaction(async () => {
				out = await fn(session);
			});
			return out as Awaited<ReturnType<typeof fn>>;
		} finally {
			await session.endSession();
		}
	},
	models: {
		AuditLog: AuditLog as unknown as ModelLike,
		History: FloorApiHistory as unknown as ModelLike,
		Request: FloorApiRequest as unknown as ModelLike
	},
	getPermission,
	now: () => Date.now(),
	log: (line) => console.warn(line)
};

let handler: ReturnType<typeof createFloorApiHandler> | null = null;

/** The route's handler (one per instance). */
export function floorApiHandler(): ReturnType<typeof createFloorApiHandler> {
	handler ??= createFloorApiHandler(liveFloorApiDeps);
	return handler;
}

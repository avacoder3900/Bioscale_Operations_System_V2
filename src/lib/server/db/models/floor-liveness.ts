import mongoose, { Schema } from 'mongoose';

/**
 * The floor server's heartbeat in the cloud (2026-12-11), written only by the Floor
 * Write API's motion.floorHeartbeat. Read by every BIMS that is not the floor: while a
 * row is newer than 90 s, a Set whose robotControl is 'floor' refuses moves here; once
 * the floor has been silent longer, robot control works from anywhere again.
 *
 * One row per floor device per 30 s slot (_id `<deviceId>:<slot>`), insert only: a
 * single lastSeenAt row updated in place would add a floor_api_history row to every
 * heartbeat (updateById keeps the prior value), so each heartbeat is its own small row
 * instead, and the TTL index throws them away after an hour.
 *
 * Indexes: { at: -1 } (the newest heartbeat); { expiresAt: 1 } TTL, expireAfterSeconds 0.
 * Not created on boot: scripts/ensure-indexes.ts, report then --apply.
 */
const floorLivenessSchema = new Schema(
	{
		_id: { type: String, required: true },
		deviceId: { type: String, required: true },
		at: { type: Date, required: true },
		expiresAt: { type: Date, required: true }
	},
	{ collection: 'floor_liveness', versionKey: false }
);

floorLivenessSchema.index({ at: -1 });
floorLivenessSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const FloorLiveness = mongoose.models.FloorLiveness || mongoose.model('FloorLiveness', floorLivenessSchema);

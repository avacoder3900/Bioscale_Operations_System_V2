/**
 * The floor login rate limit's counters (cloud side, Read-Only Floor 2026-12-11):
 * one row per fixed window and subject in `floor_login_attempts`. Rows expire by
 * the TTL index declared here; BIMS creates it only with
 * `scripts/ensure-indexes.ts --apply` (until then the limiter sweeps old rows).
 * Self-contained (mongoose only) so the index script can load it.
 */
import mongoose from 'mongoose';

const schema = new mongoose.Schema(
	{ _id: { type: String }, count: { type: Number, default: 0 }, expiresAt: { type: Date } },
	{ collection: 'floor_login_attempts', versionKey: false }
);
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const FloorLoginAttempt = (mongoose.models.FloorLoginAttempt as mongoose.Model<any>) ?? mongoose.model('FloorLoginAttempt', schema);

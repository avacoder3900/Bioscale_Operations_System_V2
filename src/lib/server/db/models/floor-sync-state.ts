import mongoose, { Schema } from 'mongoose';

/**
 * The cloud's side of a floor's outbox (LOCAL-FIRST-1-C, "Up: The Outbox"): one
 * row per floor, `_id` = floorId. appliedThroughSeq is the highest outbox seq the
 * cloud has applied through /api/agent/floor/sync ($max, so a re-sent entry
 * never moves it back). The floor's own floor_sync_state lives in its local
 * database, not here.
 */
const floorSyncStateSchema = new Schema(
	{
		_id: { type: String, required: true },
		appliedThroughSeq: { type: Number, default: 0 },
		lastSyncAt: { type: Date, default: null },
		parked: { type: Number, default: 0 },
		lastRequestPollAt: { type: Date, default: null }
	},
	{ timestamps: false }
);

export const FloorSyncState = mongoose.models.FloorSyncState || mongoose.model('FloorSyncState', floorSyncStateSchema, 'floor_sync_state');

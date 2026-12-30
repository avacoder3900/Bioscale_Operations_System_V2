import mongoose, { Schema } from 'mongoose';

/**
 * An office action on a floor-held record, sent down to the floor
 * (LOCAL-FIRST-1-C, "How The Office Sees The Floor"). Phase 3: Stop on a step run
 * the floor holds. The floor reads its pending requests (GET
 * /api/agent/floor/requests), applies each to its own copy and reports back
 * through its outbox (kind request_done).
 *
 * Indexes: { floorId: 1, status: 1, createdAt: 1 }. Not created on boot (ensure-indexes.ts).
 */
const userRef = new Schema({ _id: String, username: String }, { _id: false });

const floorRequestSchema = new Schema(
	{
		_id: { type: String, required: true },
		floorId: { type: String, required: true },
		scope: { type: String, required: true },
		runId: { type: String, default: null },
		action: { type: String, enum: ['stop'], required: true },
		by: { type: userRef, required: true },
		status: { type: String, enum: ['pending', 'done'], default: 'pending' },
		/** What the floor answered: 'sent', or the refusal ("Run Already Ended"). */
		result: { type: String, default: null },
		doneAt: { type: Date, default: null }
	},
	{ timestamps: true }
);

floorRequestSchema.index({ floorId: 1, status: 1, createdAt: 1 });

export const FloorRequest = mongoose.models.FloorRequest || mongoose.model('FloorRequest', floorRequestSchema, 'floor_requests');

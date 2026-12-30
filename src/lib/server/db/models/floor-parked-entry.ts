import mongoose, { Schema } from 'mongoose';

/**
 * A floor outbox entry the cloud refused to apply and kept for review
 * (LOCAL-FIRST-1-C, "Taking It Back By Force"): an epoch that is no longer the
 * scope's, a scope the floor does not hold, or a schema version or kind the
 * cloud does not know. `_id` = `<floorId>:<seq>`; never applied automatically.
 *
 * Indexes: { floorId: 1, parkedAt: -1 }. Not created on boot (ensure-indexes.ts).
 */
const floorParkedEntrySchema = new Schema(
	{
		_id: { type: String, required: true },
		floorId: { type: String, required: true },
		seq: { type: Number, required: true },
		scope: { type: String, default: null },
		epoch: { type: Number, default: null },
		kind: { type: String, default: null },
		schemaVersion: { type: Number, default: null },
		at: { type: Date, default: null },
		payload: { type: Schema.Types.Mixed, default: null },
		reason: { type: String, required: true },
		/** The lease as it stood when the entry was refused. */
		lease: { type: new Schema({ owner: String, epoch: Number }, { _id: false }), default: null },
		parkedAt: { type: Date, required: true },
		reviewedAt: { type: Date, default: null }
	},
	{ timestamps: false, minimize: false }
);

floorParkedEntrySchema.index({ floorId: 1, parkedAt: -1 });

export const FloorParkedEntry = mongoose.models.FloorParkedEntry || mongoose.model('FloorParkedEntry', floorParkedEntrySchema, 'floor_parked_entries');

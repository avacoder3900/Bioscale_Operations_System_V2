import mongoose, { Schema } from 'mongoose';

/**
 * Who may change a record shared with the floor server (LOCAL-FIRST-1-C, "Changing
 * Records Need A Lease"). One row per scope, in the cloud only. Phase 3 scopes are
 * `run:<stepProgramRunId>`.
 *
 * owner   'cloud' or 'floor:<floorId>'.
 * epoch   up by one at every handover (grant, release, reclaim). Every floor change
 *         carries the epoch it was made under; the cloud applies it only while that
 *         is still the current epoch and the floor still owns the scope. Anything
 *         else is parked (floor_parked_entries), never applied.
 *
 * There is no time-based expiry: only the floor's release or an admin's Reclaim
 * From Floor gives a scope back to the cloud.
 *
 * Indexes: _id only (looked up by scope); { owner: 1 } for "what does this floor hold".
 * Not created on boot: scripts/ensure-indexes.ts, report then --apply.
 */
const floorLeaseSchema = new Schema(
	{
		_id: { type: String, required: true },
		owner: { type: String, required: true },
		epoch: { type: Number, required: true },
		/** The floor the lease was last granted to (kept after a release, for the record). */
		floorId: { type: String, default: null },
		grantedAt: { type: Date, default: null },
		releasedAt: { type: Date, default: null },
		/** The floor outbox seq of the release entry that gave it back. */
		releaseSeq: { type: Number, default: null },
		/** 'release' (the floor gave it back) or 'reclaim' (taken back by force). */
		releasedBy: { type: String, default: null },
		reclaim: {
			type: new Schema({ by: { type: new Schema({ _id: String, username: String }, { _id: false }) }, reason: String, at: Date }, { _id: false }),
			default: null
		},
		/** Granted by the floor's first entry for a run it made offline (a provisional lease made good). */
		fromProvisional: { type: Boolean, default: false }
	},
	{ timestamps: true }
);

floorLeaseSchema.index({ owner: 1 });

export const FloorLease = mongoose.models.FloorLease || mongoose.model('FloorLease', floorLeaseSchema, 'floor_leases');

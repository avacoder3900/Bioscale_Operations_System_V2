import mongoose, { Schema } from 'mongoose';

/**
 * Failed sign-in counters (PRD 02 §5.1), one row per subject per 15-minute window:
 * `u:<lowercased username>:<windowStart>`, `ip:<address>:<windowStart>`,
 * `u:<username>:stepup:<windowStart>`. Rows expire by the TTL index on `expiresAt`
 * (created by scripts/ensure-indexes.ts --apply; expired rows are also ignored on read).
 */
const authAttemptSchema = new Schema(
	{
		_id: { type: String },
		count: { type: Number, default: 0 },
		// Distinct addresses seen for a username row (capped), for the "locked" email.
		ips: { type: [String], default: undefined },
		expiresAt: { type: Date }
	},
	{ collection: 'auth_attempts', versionKey: false }
);
authAttemptSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const AuthAttempt =
	(mongoose.models.AuthAttempt as mongoose.Model<any>) ?? mongoose.model('AuthAttempt', authAttemptSchema);

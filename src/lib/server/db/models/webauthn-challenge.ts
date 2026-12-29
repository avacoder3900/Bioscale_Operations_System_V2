import mongoose, { Schema } from 'mongoose';

/**
 * The pending WebAuthn challenge of one session (PRD 02 §5.4). One row per session
 * (`_id` = session id); a new ceremony replaces it; it is deleted when used and
 * expires after 5 minutes.
 */
const webauthnChallengeSchema = new Schema(
	{
		_id: { type: String },
		challenge: { type: String, required: true },
		purpose: { type: String, enum: ['register', 'stepup'], required: true },
		expiresAt: { type: Date, required: true }
	},
	{ collection: 'webauthn_challenges', versionKey: false }
);
webauthnChallengeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const WebauthnChallenge =
	(mongoose.models.WebauthnChallenge as mongoose.Model<any>) ??
	mongoose.model('WebauthnChallenge', webauthnChallengeSchema);

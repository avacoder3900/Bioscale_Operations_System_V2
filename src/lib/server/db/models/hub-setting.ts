import mongoose, { Schema } from 'mongoose';

/**
 * Hub settings: one document, `_id: 'hub'`. `spawnEnabled` is the off switch for
 * agent sessions. No document means off.
 */
const hubSettingSchema = new Schema(
	{
		_id: { type: String, default: 'hub' },
		spawnEnabled: { type: Boolean, default: false },
		updatedBy: { type: String, default: null },
		updatedAt: { type: Date, default: null },
		// PRD 07 § 5.2: when a runner last called BIMS, and when the "runner silent" email went out.
		runnerLastSeenAt: { type: Date, default: null },
		runnerLastSeenId: { type: String, default: null },
		runnerAlertSentAt: { type: Date, default: null }
	},
	{ collection: 'hub_settings', versionKey: false }
);

export const HubSetting =
	(mongoose.models.HubSetting as mongoose.Model<any>) || mongoose.model('HubSetting', hubSettingSchema);

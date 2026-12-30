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
		runnerAlertSentAt: { type: Date, default: null },
		// PRD 14 §5 D1: which numbered workstation is the chemistry bench. Not decided yet: unset = none.
		chemistryBenchStation: { type: Number, default: undefined },
		// PRD 19 R17: kill switch for phone notifications. Missing = on.
		pushEnabled: { type: Boolean, default: true }
	},
	{ collection: 'hub_settings', versionKey: false }
);

export const HubSetting =
	(mongoose.models.HubSetting as mongoose.Model<any>) || mongoose.model('HubSetting', hubSettingSchema);

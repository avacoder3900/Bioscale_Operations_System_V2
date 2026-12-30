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
		pushEnabled: { type: Boolean, default: true },
		// PRD 23 R1: soft caps. Unset = the defaults in $lib/shared/goals (6, 3, 60).
		nowCap: { type: Number, default: undefined },
		activeGoalCap: { type: Number, default: undefined },
		laterFlagDays: { type: Number, default: undefined },
		// PRD 22 R22: above this many open goals in Now and Next the goals screen warns. Unset = 10. Advice only.
		goalCountAdvice: { type: Number, default: undefined },
		// Hub PRD 30 R14: usernames who see and apply the morning review. Unset = ['jacob'] (synthesis/reviewers.ts).
		reviewers: { type: [String], default: undefined }
	},
	{ collection: 'hub_settings', versionKey: false }
);

export const HubSetting =
	(mongoose.models.HubSetting as mongoose.Model<any>) || mongoose.model('HubSetting', hubSettingSchema);

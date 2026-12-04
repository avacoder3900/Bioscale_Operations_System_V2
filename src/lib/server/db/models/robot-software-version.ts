import mongoose, { Schema } from 'mongoose';

/**
 * The OT-2's own software version as BIMS has seen it (STEP-PROGRAM-1 §9.5):
 * one row per robot (`_id` = OpentronsRobot._id). `first` is the version when
 * BIMS first saw the robot, `current` the newest, and every change is kept in
 * `changes`. Fed by the bridge heartbeat (metadata.health) and the step
 * runner's heartbeat (robot.api_version / system_version). The Run tab shows
 * "Robot Software Changed: <from> → <to>" while current differs from first.
 * Written only by $lib/server/step-program/software-version.
 */
const versionSchema = new Schema({ api: { type: String, default: null }, system: { type: String, default: null }, at: Date }, { _id: false });

const robotSoftwareVersionSchema = new Schema(
	{
		_id: { type: String, required: true },
		first: { type: versionSchema, required: true },
		current: { type: versionSchema, required: true },
		changes: {
			type: [
				new Schema(
					{
						from: { type: versionSchema, default: null },
						to: { type: versionSchema, default: null },
						at: Date,
						/** 'bridge' | 'runner' — which heartbeat saw it first. */
						source: String
					},
					{ _id: false }
				)
			],
			default: []
		}
	},
	{ timestamps: true, minimize: false }
);

export const RobotSoftwareVersion =
	mongoose.models.RobotSoftwareVersion || mongoose.model('RobotSoftwareVersion', robotSoftwareVersionSchema, 'robot_software_versions');

import mongoose, { Schema } from 'mongoose';

/**
 * Robot arm — a sequence (ARM-06 Animate): move sets played one after
 * another, with a join transition between each pair (the arm tweens from
 * the previous set's last pose to the next set's first; duration automatic
 * unless set). Saving to the Pi writes the whole rendered sequence as a
 * recording (`savedAs`), replayable from the Control tab and usable in tasks.
 */
const operatorRef = new Schema({ _id: { type: String }, username: { type: String } }, { _id: false });

const itemSchema = new Schema(
	{
		moveSetId: { type: String, required: true },
		/** null = automatic from the distance between the poses. */
		joinDurationS: { type: Number, default: null },
		joinEasing: { type: String, enum: ['ease', 'linear', 'in', 'out', 'flow'], default: 'ease' }
	},
	{ _id: false }
);

const robotArmSequenceSchema = new Schema(
	{
		_id: { type: String, required: true },
		/** Robot Arm Set (ROBOT-ARM-SETS-DESIGN Step 6). Missing = written before Step 6, belongs to Set 1. */
		setId: { type: String, default: undefined },
		name: { type: String, required: true, trim: true },
		notes: { type: String, default: null },
		items: { type: [itemSchema], default: [] },
		createdBy: { type: operatorRef },
		updatedBy: { type: operatorRef },
		lastPlay: {
			at: Date,
			by: operatorRef,
			runId: String,
			durationS: Number,
			/** Where the play leaves the arm (last keyframe, without droop trim) — settleAfterPlay. */
			end: { poseId: String, target: { type: [Number], default: undefined } },
			settledAt: { type: Date, default: null }
		},
		savedAs: {
			type: [new Schema({ name: String, at: Date, by: operatorRef, frames: Number, durationS: Number }, { _id: false })],
			default: []
		},
		archivedAt: { type: Date, default: null },
		/** Floor Write API (2026-12-11): who archived it. The floor archives in place (archivedAt/archivedBy) instead of deleting. */
		archivedBy: { type: operatorRef, default: null }
	},
	{ timestamps: true, minimize: false }
);

robotArmSequenceSchema.index({ archivedAt: 1, name: 1 });
robotArmSequenceSchema.index({ setId: 1, archivedAt: 1, name: 1 });

export const RobotArmSequence = mongoose.models.RobotArmSequence || mongoose.model('RobotArmSequence', robotArmSequenceSchema, 'robot_arm_sequences');

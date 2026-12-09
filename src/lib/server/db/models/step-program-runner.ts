import mongoose, { Schema } from 'mongoose';

/**
 * The OT-2 step runner's last heartbeat (STEP-PROGRAM-1 §7.1 / §9.4): ONE row
 * per device (`_id` = deviceId, ot2-<slot>-steprunner), overwritten every
 * ~10 s — liveness, not history. Run Mode readiness reads it ("Runner Offline"
 * after 60 s). Written only by $lib/server/step-program (POST
 * /api/agent/step-runner/heartbeat).
 */
const stepProgramRunnerSchema = new Schema(
	{
		_id: { type: String, required: true },
		/** OpentronsRobot._id the deviceId maps to; null when no robot matches. */
		robotId: { type: String, default: null },
		lastSeenAt: { type: Date, required: true },
		/** The runner's own version string. */
		version: { type: String, default: null },
		/** Subset of the robot's GET /health. */
		robot: {
			apiVersion: { type: String, default: null },
			systemVersion: { type: String, default: null },
			robotSerial: { type: String, default: null },
			name: { type: String, default: null }
		},
		armLink: {
			up: { type: Boolean, default: null },
			rttMs: { type: Number, default: null },
			clockOffsetMs: { type: Number, default: null }
		},
		/** Runner 0.6.1+: whether it reaches the lab Mac's floor helper (null: not configured or an older runner). */
		floorLink: {
			up: { type: Boolean, default: null }
		},
		/** The runner's own state word (idle, preflight, running, paused, …). */
		state: { type: String, default: null },
		runId: { type: String, default: null }
	},
	{ timestamps: false, minimize: false }
);

export const StepProgramRunner =
	mongoose.models.StepProgramRunner || mongoose.model('StepProgramRunner', stepProgramRunnerSchema, 'step_program_runners');

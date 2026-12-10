import mongoose, { Schema } from 'mongoose';
import { generateId } from '../utils.js';

/**
 * RobotArmSetup (2026-12-10, docs/agent/LINES-DESIGN.md): one OT-2 plus its arm
 * Pi and everything attached to that Pi (arm, cameras, chute scanner, conveyor,
 * solenoids, calibrations). Today there is one: Setup 1 = OT-2 B07 + arm-pi.
 *
 * Setup 1 keeps every legacy singleton id (`legacy`), so old rows and old server
 * instances keep working while code moves over; Setup N uses ids keyed by its _id.
 *
 * The Pi's key is never stored in plain text: `armPi.keyHash` holds a hash of
 * this Pi's own key once per-Pi keys exist (Decision 2). It is `select: false`,
 * so no load function returns it by accident. Until then BIMS uses the shared
 * ROBOT_ARM_API_KEY.
 *
 * Written only by scripts/seed-robot-arm-setup.ts today; a service that audits
 * each change comes with the Setup editor.
 */
const armPiSchema = new Schema(
	{
		/** The Pi's identity on inbound calls (`x-arm-device`, Step 5). Setup 1: 'robot-arm-pi'. */
		deviceId: { type: String, required: true },
		/** e.g. 'alejandrospi3'. */
		hostname: { type: String, default: null },
		/** The Pi on the floor network, e.g. http://10.42.0.11:8000 (Step 9). */
		lanUrl: { type: String, default: null },
		/** The Pi's Tailscale Funnel origin. Setup 1: today's ROBOT_ARM_BASE_URL, which still wins until Step 10. */
		funnelUrl: { type: String, default: null },
		/** Hash of this Pi's own key; filled when per-Pi keys are issued. Never the key itself. */
		keyHash: { type: String, default: null, select: false },
		/** When keyHash was last set. */
		keySetAt: { type: Date, default: null }
	},
	{ _id: false }
);

/** Setup 1 only: the singleton ids it keeps so nothing needs migrating. */
const legacyIdsSchema = new Schema(
	{
		settingsId: { type: String, default: null },
		homeId: { type: String, default: null },
		leaseId: { type: String, default: null },
		endpointId: { type: String, default: null },
		deviceEventId: { type: String, default: null }
	},
	{ _id: false }
);

const actorSchema = new Schema({ _id: String, username: String }, { _id: false });

const robotArmSetupSchema = new Schema(
	{
		_id: { type: String, default: () => generateId() },
		/** 1, 2, 3: shown as "Setup 1". */
		number: { type: Number, required: true },
		name: { type: String, required: true },
		/** OpentronsRobot._id of the OT-2 this arm feeds. */
		robotId: { type: String, required: true },
		/** StepProgramRunner._id on that OT-2, ot2-<slot>-steprunner. */
		runnerDeviceId: { type: String, default: null },
		armPi: { type: armPiSchema, required: true },
		/** Camera names on this Pi. */
		cameras: { type: [String], default: [] },
		legacy: { type: legacyIdsSchema, default: null },
		active: { type: Boolean, default: true },
		createdBy: { type: actorSchema, default: null },
		updatedBy: { type: actorSchema, default: null }
	},
	{ timestamps: true }
);

robotArmSetupSchema.index({ robotId: 1 }, { unique: true });
robotArmSetupSchema.index({ 'armPi.deviceId': 1 }, { unique: true });
robotArmSetupSchema.index({ number: 1 }, { unique: true });

export const RobotArmSetup =
	mongoose.models.RobotArmSetup || mongoose.model('RobotArmSetup', robotArmSetupSchema, 'robot_arm_setups');

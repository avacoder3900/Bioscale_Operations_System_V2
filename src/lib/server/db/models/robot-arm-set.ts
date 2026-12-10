import mongoose, { Schema } from 'mongoose';
import { generateId } from '../utils.js';

/**
 * RobotArmSet (2026-12-10, docs/agent/ROBOT-ARM-SETS-DESIGN.md): one arm Pi, one robot
 * arm and one Opentron, plus that Pi's own controls (solenoids and conveyor
 * belt on its GPIO) and its camera(s). Today there is one: Set 1 = Robot 3 B07
 * with its arm and arm Pi.
 *
 * `controls` is an open list: `kind` is a plain string, so a new kind of
 * control needs no schema change. `cameras` records which cameras belong to
 * the Set; where a camera is served from (today the Pi) is not fixed here, so
 * it can move to the Mac or another process later.
 *
 * Set 1 keeps every legacy singleton id (`legacy`), so old rows and old server
 * instances keep working while code moves over; Set N uses ids keyed by its _id.
 *
 * The Pi's key is never stored in plain text: `armPi.keyHash` holds a hash of
 * this Pi's own key once per-Pi keys exist (Decision 2). It is `select: false`,
 * so no load function returns it by accident. Until then BIMS uses the shared
 * ROBOT_ARM_API_KEY.
 *
 * Written only by scripts/seed-robot-arm-set.ts today; a service that audits
 * each change comes with the Set editor.
 */
const opentronSchema = new Schema(
	{
		/** OpentronsRobot._id of the OT-2 this arm feeds. */
		robotId: { type: String, required: true },
		name: { type: String, default: null }
	},
	{ _id: false }
);

const armSchema = new Schema({ name: { type: String, default: null } }, { _id: false });

const armPiSchema = new Schema(
	{
		name: { type: String, default: null },
		/** The Pi's identity on inbound calls (`x-arm-device`, Step 5). Set 1: 'robot-arm-pi'. */
		deviceId: { type: String, required: true },
		/** e.g. 'alejandrospi3'. */
		hostname: { type: String, default: null },
		/** The Pi on the floor network, e.g. http://10.42.0.11:8000 (Step 9). */
		lanUrl: { type: String, default: null },
		/** The Pi's Tailscale Funnel origin. Set 1: today's ROBOT_ARM_BASE_URL, which still wins until Step 10. */
		funnelUrl: { type: String, default: null },
		/** Hash of this Pi's own key; filled when per-Pi keys are issued. Never the key itself. */
		keyHash: { type: String, default: null, select: false },
		/** When keyHash was last set. */
		keySetAt: { type: Date, default: null }
	},
	{ _id: false }
);

const cameraSchema = new Schema({ name: { type: String, required: true } }, { _id: false });

/**
 * One thing the Set drives: 'solenoid', 'conveyor', or any later kind.
 * `gpio` is the Broadcom GPIO number the Pi drives (conveyor: GPIO 22);
 * `pin` is the physical header pin (conveyor: Pin 15), when known. They are
 * different numbers.
 */
const controlSchema = new Schema(
	{
		kind: { type: String, required: true },
		name: { type: String, required: true },
		gpio: { type: Number, default: null },
		pin: { type: Number, default: null }
	},
	{ _id: false }
);

/** Set 1 only: the singleton ids it keeps so nothing needs migrating. */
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

const robotArmSetSchema = new Schema(
	{
		_id: { type: String, default: () => generateId() },
		/** 1, 2, 3: shown as "Set 1". */
		number: { type: Number, required: true },
		name: { type: String, required: true },
		opentron: { type: opentronSchema, required: true },
		arm: { type: armSchema, default: () => ({}) },
		armPi: { type: armPiSchema, required: true },
		cameras: { type: [cameraSchema], default: [] },
		controls: { type: [controlSchema], default: [] },
		/** StepProgramRunner._id on the Opentron, ot2-<slot>-steprunner. */
		runnerDeviceId: { type: String, default: null },
		legacy: { type: legacyIdsSchema, default: null },
		active: { type: Boolean, default: true },
		createdBy: { type: actorSchema, default: null },
		updatedBy: { type: actorSchema, default: null }
	},
	{ timestamps: true }
);

robotArmSetSchema.index({ 'opentron.robotId': 1 }, { unique: true });
robotArmSetSchema.index({ 'armPi.deviceId': 1 }, { unique: true });
robotArmSetSchema.index({ number: 1 }, { unique: true });

export const RobotArmSet =
	mongoose.models.RobotArmSet || mongoose.model('RobotArmSet', robotArmSetSchema, 'robot_arm_sets');

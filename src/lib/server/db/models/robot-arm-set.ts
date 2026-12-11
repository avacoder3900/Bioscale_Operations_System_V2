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
 * The Pi's key (Decision 2): each Pi signs its calls to BIMS with its own
 * Ed25519 key, and BIMS keeps only the public half (`armPi.publicKey`, not a
 * secret). `armPi.keyHash` (select: false) is not used by that scheme. A Pi
 * without its own key uses the shared ROBOT_ARM_API_KEY, which only Set 1 may use.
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
		/** When keyHash or publicKey was last set. */
		keySetAt: { type: Date, default: null },
		/**
		 * The Pi's own Ed25519 PUBLIC key (base64, raw 32 bytes). The Pi signs its
		 * calls to BIMS with the private half, which never leaves the Pi
		 * ($lib/server/arm-pi-auth.ts). Not a secret. Written by scripts/arm-pi-device-key.ts.
		 */
		publicKey: { type: String, default: null },
		/** First 16 hex of sha256(raw public key), as the Pi sends it in x-arm-key-id. */
		keyId: { type: String, default: null },
		/**
		 * How BIMS lets this Set's Pi in ($lib/server/arm-pi-auth.ts): 'either' takes the
		 * Pi's signature or the shared key (Set 1 only); 'signed' takes only a valid
		 * signature. The env ARM_PI_AUTH_MODE, when set, wins over this. Written by
		 * scripts/arm-pi-auth-mode.ts.
		 */
		authMode: { type: String, enum: ['either', 'signed'], default: 'either' }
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
		/**
		 * Where this Set's arm and Opentron may be moved from (2026-12-11, Floor Write API):
		 * 'anywhere' (default, today) or 'floor' = only the floor server (the lab Mac,
		 * BIMS_ROLE=floor). Off the floor every move is then refused with "Robot Control
		 * Is On The Floor"; Stop always works. Written by scripts/robot-control-mode.ts.
		 */
		robotControl: { type: String, enum: ['anywhere', 'floor'], default: 'anywhere' },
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

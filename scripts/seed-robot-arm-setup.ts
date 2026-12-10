/**
 * Seed Robot Arm Setup 1 (docs/agent/LINES-DESIGN.md, Step 1): today's one OT-2
 * plus its arm Pi, filled from what BIMS already uses.
 *
 *   npx tsx --tsconfig tsconfig.json scripts/seed-robot-arm-setup.ts            # report only
 *   npx tsx --tsconfig tsconfig.json scripts/seed-robot-arm-setup.ts --apply    # write
 *
 * Sources:
 *   robotId         arm_wax_fill_settings 'default'.robotId (else B07)
 *   name            opentrons_robots name of that robot
 *   runnerDeviceId  newest step_program_runners row for that robot
 *   armPi.funnelUrl ROBOT_ARM_BASE_URL (never printed)
 *   armPi.hostname  newest robot_arm_chute_scans host (else alejandrospi3)
 *   cameras         camera names on presets and tag calibrations
 *   legacy          the singleton ids Setup 1 keeps: 'default', 'home', 'arm', 'tunnel', 'robot-arm-pi'
 *
 * No key material: armPi.keyHash stays null until per-Pi keys are issued.
 * Idempotent: an existing Setup 1 (same number, robot or Pi) is reported, never changed.
 * Nothing reads robot_arm_setups yet without a fallback, so this is safe to run at any time.
 * After the first apply, run scripts/ensure-indexes.ts (report, then --apply) for its indexes.
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import { AuditLog, RobotArmSetup } from '../src/lib/server/db/models/index.js';
import { generateId } from '../src/lib/server/db/utils.js';

const APPLY = process.argv.includes('--apply');

const B07_ROBOT_ID = '2vIu0fzsbqzkZ7_Zjj3h2';
const ARM_PI_DEVICE_ID = 'robot-arm-pi';
const ARM_PI_HOSTNAME = 'alejandrospi3';
const LEGACY = { settingsId: 'default', homeId: 'home', leaseId: 'arm', endpointId: 'tunnel', deviceEventId: 'robot-arm-pi' };

async function main() {
	const uri = process.env.MONGODB_URI;
	if (!uri) throw new Error('MONGODB_URI not set');
	await mongoose.connect(uri);
	const db = mongoose.connection.db!;

	const settings = (await db.collection('arm_wax_fill_settings').findOne({ _id: 'default' as never }, { projection: { robotId: 1 } })) as { robotId?: string } | null;
	const robotId = settings?.robotId || B07_ROBOT_ID;
	const robot = (await db.collection('opentrons_robots').findOne({ _id: robotId as never }, { projection: { name: 1 } })) as { name?: string } | null;
	const runner = (await db
		.collection('step_program_runners')
		.find({ robotId })
		.project({ _id: 1, lastSeenAt: 1 })
		.sort({ lastSeenAt: -1 })
		.limit(1)
		.next()) as { _id: string; lastSeenAt?: Date } | null;
	const scan = (await db
		.collection('robot_arm_chute_scans')
		.find({ host: { $type: "string", $ne: "" } })
		.project({ host: 1 })
		.sort({ at: -1 })
		.limit(1)
		.next()) as { host?: string } | null;
	const cameraNames = new Set<string>();
	for (const coll of ['robot_arm_camera_presets', 'robot_arm_tag_calibrations']) {
		for (const name of await db.collection(coll).distinct('cameraName')) if (typeof name === 'string' && name) cameraNames.add(name);
	}
	const tunnel = (await db.collection('robot_arm_endpoints').findOne({ _id: 'tunnel' as never }, { projection: { registeredAt: 1 } })) as { registeredAt?: Date } | null;
	const funnelUrl = process.env.ROBOT_ARM_BASE_URL?.trim().replace(/\/+$/, '') || null;

	const doc = {
		_id: generateId(),
		number: 1,
		name: robot?.name ? `${robot.name} Arm` : 'B07 Arm',
		robotId,
		runnerDeviceId: runner?._id ?? null,
		armPi: { deviceId: ARM_PI_DEVICE_ID, hostname: scan?.host || ARM_PI_HOSTNAME, lanUrl: null, funnelUrl, keyHash: null, keySetAt: null },
		cameras: [...cameraNames].sort(),
		legacy: LEGACY,
		active: true,
		createdBy: { _id: 'system', username: 'seed-robot-arm-setup' },
		updatedBy: null
	};

	const existing = (await RobotArmSetup.findOne({ $or: [{ number: 1 }, { robotId }, { 'armPi.deviceId': ARM_PI_DEVICE_ID }] })
		.select('_id number name robotId')
		.lean()) as { _id: string; number: number; name: string; robotId: string } | null;

	// Never print the Funnel URL or anything key-like: the report says where each value came from.
	const shown = { ...doc, armPi: { ...doc.armPi, funnelUrl: funnelUrl ? '<ROBOT_ARM_BASE_URL, set>' : null } };
	console.log(`Mode: ${APPLY ? 'APPLY' : 'report only (pass --apply to write)'}`);
	console.log('Sources:');
	console.log(`  robotId         ${settings?.robotId ? "arm_wax_fill_settings 'default'" : 'B07 constant (settings had none)'}`);
	console.log(`  name            ${robot?.name ? 'opentrons_robots' : 'default (robot not found)'}`);
	console.log(`  runnerDeviceId  ${runner ? `step_program_runners (last seen ${runner.lastSeenAt?.toISOString?.() ?? 'never'})` : 'none found'}`);
	console.log(`  armPi.hostname  ${scan?.host ? 'robot_arm_chute_scans host' : 'default'}`);
	console.log(`  armPi.funnelUrl ${funnelUrl ? 'ROBOT_ARM_BASE_URL' : 'ROBOT_ARM_BASE_URL not set: null'}`);
	console.log(`  tunnel row      ${tunnel ? `present (registered ${tunnel.registeredAt?.toISOString?.() ?? '?'}); stays in robot_arm_endpoints` : 'absent'}`);
	console.log('Document:');
	console.log(JSON.stringify(shown, null, 2));

	if (existing) {
		console.log(`Setup already present: ${existing._id} (Setup ${existing.number}, ${existing.name}, robot ${existing.robotId}). Nothing written.`);
		return;
	}
	if (!APPLY) {
		console.log('Would insert 1 robot_arm_setups row and 1 audit_log row.');
		return;
	}
	await RobotArmSetup.create(doc);
	await AuditLog.create({
		_id: generateId(),
		tableName: 'robot_arm_setups',
		recordId: doc._id,
		action: 'INSERT',
		oldData: null,
		newData: { ...shown, armPi: { ...shown.armPi, funnelUrl: funnelUrl ? 'set' : null } },
		changedBy: 'seed-robot-arm-setup'
	});
	console.log(`Inserted Setup 1: ${doc._id}. Now run scripts/ensure-indexes.ts (report, then --apply).`);
}

main()
	.catch((err) => {
		console.error(err instanceof Error ? err.message : err);
		process.exitCode = 1;
	})
	.finally(() => mongoose.disconnect());

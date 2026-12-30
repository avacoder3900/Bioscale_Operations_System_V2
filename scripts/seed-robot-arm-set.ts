/**
 * Seed Robot Arm Set 1 (docs/agent/ROBOT-ARM-SETS-DESIGN.md, Step 1): one arm Pi, one
 * robot arm and one Opentron, plus the Pi's solenoids, conveyor belt and camera.
 *
 *   npx tsx --tsconfig tsconfig.json scripts/seed-robot-arm-set.ts            # report only
 *   npx tsx --tsconfig tsconfig.json scripts/seed-robot-arm-set.ts --apply    # write
 *
 * Sources:
 *   names            the user's names (2026-12-10): Set, Opentron, Robot Arm, Robot Arm Pi
 *   opentron.robotId Robot 3 B07; warns if arm_wax_fill_settings 'default'.robotId differs
 *   runnerDeviceId   newest step_program_runners row for that robot
 *   armPi.funnelUrl  ROBOT_ARM_BASE_URL (never printed)
 *   armPi.hostname   newest robot_arm_chute_scans host (else alejandrospi3)
 *   cameras          camera names on presets and tag calibrations ('external' today)
 *   controls         solenoids from SOLENOIDS and the belt from CONVEYOR_FIRE ($lib/robot-arm/animation,
 *                    the same GPIO numbers as the Pi's gpio.py SOLENOID_GPIO_PINS "17,27" and
 *                    conveyor.py CONVEYOR_GPIO_PIN 22). Physical pins from the 40-pin header:
 *                    GPIO 17 = Pin 11, GPIO 27 = Pin 13, GPIO 22 = Pin 15.
 *   legacy           the singleton ids Set 1 keeps: 'default', 'home', 'arm', 'tunnel', 'robot-arm-pi'
 *
 * No key material: armPi.keyHash stays null until per-Pi keys are issued.
 * Refuses to touch an existing Set (same number, Opentron or Pi): it is reported, never changed.
 * Safe to run at any time: the client reads Set 1 with a fallback to today's env.
 * After the first apply, run scripts/ensure-indexes.ts (report, then --apply) for its indexes.
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import { AuditLog, RobotArmSet } from '../src/lib/server/db/models/index.js';
import { generateId } from '../src/lib/server/db/utils.js';
import { CONVEYOR_FIRE, SOLENOIDS } from '../src/lib/robot-arm/animation.js';
import { physicalPinOf } from '../src/lib/robot-arm/header-pins.js';

const APPLY = process.argv.includes('--apply');

const B07_ROBOT_ID = '2vIu0fzsbqzkZ7_Zjj3h2';
const NAMES = {
	set: 'Robot 3 B07 Set',
	opentron: 'Robot 3 B07',
	arm: 'Robot 3 B07 Robot Arm',
	armPi: 'Robot 3 B07 Robot Arm Pi'
};
const ARM_PI_DEVICE_ID = 'robot-arm-pi';
const ARM_PI_HOSTNAME = 'alejandrospi3';
const LEGACY = { settingsId: 'default', homeId: 'home', leaseId: 'arm', endpointId: 'tunnel', deviceEventId: 'robot-arm-pi' };

async function main() {
	const uri = process.env.MONGODB_URI;
	if (!uri) throw new Error('MONGODB_URI not set');
	// Never build indexes or collections implicitly: ensure-indexes.ts does that on purpose.
	await mongoose.connect(uri, { autoIndex: false, autoCreate: false });
	const db = mongoose.connection.db!;

	const robotId = B07_ROBOT_ID;
	const settings = (await db.collection('arm_wax_fill_settings').findOne({ _id: 'default' as never }, { projection: { robotId: 1 } })) as { robotId?: string } | null;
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
		.find({ host: { $type: 'string', $ne: '' } })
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

	const controls = [
		...SOLENOIDS.map((s) => ({ kind: 'solenoid', name: s.label, gpio: s.pin, pin: physicalPinOf(s.pin) })),
		{ kind: 'conveyor', name: CONVEYOR_FIRE.label, gpio: CONVEYOR_FIRE.pin, pin: physicalPinOf(CONVEYOR_FIRE.pin) }
	];

	const doc = {
		_id: generateId(),
		number: 1,
		name: NAMES.set,
		opentron: { robotId, name: NAMES.opentron },
		arm: { name: NAMES.arm },
		armPi: { name: NAMES.armPi, deviceId: ARM_PI_DEVICE_ID, hostname: scan?.host || ARM_PI_HOSTNAME, lanUrl: null, funnelUrl, keyHash: null, keySetAt: null },
		cameras: [...cameraNames].sort().map((name) => ({ name })),
		controls,
		runnerDeviceId: runner?._id ?? null,
		legacy: LEGACY,
		active: true,
		createdBy: { _id: 'system', username: 'seed-robot-arm-set' },
		updatedBy: null
	};

	const existing = (await RobotArmSet.findOne({ $or: [{ number: 1 }, { 'opentron.robotId': robotId }, { 'armPi.deviceId': ARM_PI_DEVICE_ID }] })
		.select('_id number name opentron')
		.lean()) as { _id: string; number: number; name: string; opentron?: { robotId?: string } } | null;

	// Never print the Funnel URL or anything key-like: the report says where each value came from.
	const shown = { ...doc, armPi: { ...doc.armPi, funnelUrl: funnelUrl ? '<ROBOT_ARM_BASE_URL, set>' : null } };
	console.log(`Mode: ${APPLY ? 'APPLY' : 'report only (pass --apply to write)'}`);
	console.log('Sources:');
	console.log(`  opentron        Robot 3 B07; arm settings robot ${settings?.robotId === robotId ? 'matches' : `DIFFERS (${settings?.robotId ?? 'none'})`}; BIMS robot name "${robot?.name ?? 'not found'}"`);
	console.log(`  runnerDeviceId  ${runner ? `step_program_runners (last seen ${runner.lastSeenAt?.toISOString?.() ?? 'never'})` : 'none found'}`);
	console.log(`  armPi.hostname  ${scan?.host ? 'robot_arm_chute_scans host' : 'default'}`);
	console.log(`  armPi.funnelUrl ${funnelUrl ? 'ROBOT_ARM_BASE_URL' : 'ROBOT_ARM_BASE_URL not set: null'}`);
	console.log(`  cameras         camera presets and tag calibrations`);
	console.log(`  controls        $lib/robot-arm/animation SOLENOIDS + CONVEYOR_FIRE; physical pins from the 40-pin header`);
	console.log(`  tunnel row      ${tunnel ? `present (registered ${tunnel.registeredAt?.toISOString?.() ?? '?'}); stays in robot_arm_endpoints` : 'absent'}`);
	console.log('Document:');
	console.log(JSON.stringify(shown, null, 2));

	if (existing) {
		console.log(`Set already present: ${existing._id} (Set ${existing.number}, ${existing.name}, robot ${existing.opentron?.robotId ?? '?'}). Nothing written.`);
		return;
	}
	if (!APPLY) {
		console.log('Would insert 1 robot_arm_sets row and 1 audit_log row.');
		return;
	}
	await RobotArmSet.create(doc);
	await AuditLog.create({
		_id: generateId(),
		tableName: 'robot_arm_sets',
		recordId: doc._id,
		action: 'INSERT',
		oldData: null,
		newData: { ...shown, armPi: { ...shown.armPi, funnelUrl: funnelUrl ? 'set' : null } },
		changedBy: 'seed-robot-arm-set'
	});
	console.log(`Inserted Set 1: ${doc._id}. Now run scripts/ensure-indexes.ts (report, then --apply).`);
}

main()
	.catch((err) => {
		console.error(err instanceof Error ? err.message : err);
		process.exitCode = 1;
	})
	.finally(() => mongoose.disconnect());

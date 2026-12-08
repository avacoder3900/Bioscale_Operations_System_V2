/**
 * ARM-LINE-PIN (2026-12-08, Alejandro): freeze a robot's rack definitions for its robot arm workflow.
 *
 *   npx tsx --tsconfig tsconfig.json scripts/pin-arm-line-labware.ts --robot B07           # report only
 *   npx tsx --tsconfig tsconfig.json scripts/pin-arm-line-labware.ts --robot B07 --apply   # write the pins
 *
 * Pins every rack the robot's arm line uses: each load name with an arm_line_labware_offsets row
 * for the robot (the 20 uL tips, the p300's 200 uL tips, the tube rack), plus the stage protocol's
 * wax racks. Each pin is a copy of the shared labware_definitions row as it is now. A load name
 * already pinned is left alone (the pin is never refreshed from the shared row); --replace re-copies.
 * One AuditLog row per pin written.
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import { ArmLineLabwarePin, ArmLineLabwareOffset, LabwareDefinition, OpentronsRobot, AuditLog } from '../src/lib/server/db/models/index.js';
import { generateId } from '../src/lib/server/db/utils.js';

const WAX_STAGE_RACKS = ['cosmas_and_damian_drybath_tuberack', 'cosmasanddamian_96_tiprack_20ul'];

const arg = (name: string) => {
	const i = process.argv.indexOf(name);
	return i >= 0 ? process.argv[i + 1] : undefined;
};
const apply = process.argv.includes('--apply');
const replace = process.argv.includes('--replace');
const robotArg = arg('--robot');
const uri = process.env.MONGODB_URI;
if (!uri) {
	console.error('MONGODB_URI not set in .env');
	process.exit(1);
}
if (!robotArg) {
	console.error('--robot <name, slot like B07, or id> is required');
	process.exit(1);
}

async function main() {
	await mongoose.connect(uri!);
	const robots = (await OpentronsRobot.find({}, { name: 1 }).lean()) as any[];
	const robot = robots.find((r) => String(r._id) === robotArg || String(r.name ?? '') === robotArg || new RegExp(`${robotArg}\\s*$`).test(String(r.name ?? '')));
	if (!robot) throw new Error(`No robot matches ${robotArg}`);
	const robotId = String(robot._id);
	console.log(`Robot: ${robot.name} (${robotId})${apply ? '' : '  [report only]'}`);

	const offsetRows = (await ArmLineLabwareOffset.find({ robotId }).select('loadName').lean()) as any[];
	const loadNames = [...new Set([...offsetRows.map((r) => String(r.loadName)), ...WAX_STAGE_RACKS])].sort();

	for (const loadName of loadNames) {
		const shared = (await LabwareDefinition.find({ loadName }).lean()) as any[];
		if (shared.length !== 1) {
			console.log(`  ${loadName}: ${shared.length} shared rows, skipped`);
			continue;
		}
		const def = shared[0];
		const body = def.definition;
		const namespace = String(body?.namespace ?? def.namespace);
		const version = Number(body?.version ?? def.version ?? 1);
		const existing = (await ArmLineLabwarePin.findOne({ robotId, loadName }).lean()) as any;
		const same = existing && JSON.stringify(existing.definition) === JSON.stringify(body);
		const a1 = body?.wells?.A1;
		const label = `${loadName}  ${namespace}/${version}  A1 (${a1?.x}, ${a1?.y}, ${a1?.z})`;
		if (existing && !replace) {
			console.log(`  ${label}: already pinned ${new Date(existing.pinnedAt).toISOString()}${same ? ', same as shared' : ', DIFFERS from shared (kept)'}`);
			continue;
		}
		console.log(`  ${label}: ${existing ? 'replace' : 'pin'}`);
		if (!apply) continue;
		const now = new Date();
		const doc = {
			robotId,
			loadName,
			namespace,
			version,
			definition: body,
			sourceDefinitionId: String(def._id),
			pinnedAt: now,
			pinnedBy: { _id: null, username: 'claude (req: Alejandro)' },
			note: 'Frozen for the robot arm workflow on 2026-12-08: shared definition edits no longer move this robot\'s arm line.'
		};
		const saved = (await ArmLineLabwarePin.findOneAndUpdate(
			{ robotId, loadName },
			{ $set: doc, $setOnInsert: { _id: generateId() } },
			{ upsert: true, new: true }
		).lean()) as any;
		await AuditLog.create({
			_id: generateId(),
			action: existing ? 'arm_line_labware_pin.replace' : 'arm_line_labware_pin.create',
			resourceType: 'arm_line_labware_pins',
			resourceId: String(saved._id),
			userId: null,
			username: 'claude (req: Alejandro)',
			timestamp: now,
			details: { robotId, robotName: robot.name, loadName, namespace, version, sourceDefinitionId: String(def._id) }
		});
	}
	await mongoose.disconnect();
}

main().catch(async (e) => {
	console.error(e instanceof Error ? e.message : e);
	await mongoose.disconnect();
	process.exit(1);
});

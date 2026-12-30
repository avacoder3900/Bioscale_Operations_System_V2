/**
 * Fill the physical header pin of each GPIO control on Robot Arm Set 1
 * (2026-12-10): GPIO 17 = Pin 11, GPIO 27 = Pin 13, GPIO 22 = Pin 15
 * ($lib/robot-arm/header-pins). Set 1 was seeded with the two solenoids' pins empty.
 *
 *   npx tsx --tsconfig tsconfig.json scripts/set-robot-arm-set-controls.ts            # report only
 *   npx tsx --tsconfig tsconfig.json scripts/set-robot-arm-set-controls.ts --apply    # write
 *
 * Changes only `pin` on controls whose GPIO has a known header pin and whose pin
 * differs; nothing else. Writes one audit_log row with the old and new controls.
 * Idempotent: a second run finds nothing to change.
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import { AuditLog, RobotArmSet } from '../src/lib/server/db/models/index.js';
import { generateId } from '../src/lib/server/db/utils.js';
import { physicalPinOf } from '../src/lib/robot-arm/header-pins.js';

const APPLY = process.argv.includes('--apply');

interface Control {
	kind: string;
	name: string;
	gpio?: number | null;
	pin?: number | null;
}

async function main() {
	const uri = process.env.MONGODB_URI;
	if (!uri) throw new Error('MONGODB_URI not set');
	// Never build indexes or collections implicitly: ensure-indexes.ts does that on purpose.
	await mongoose.connect(uri, { autoIndex: false, autoCreate: false });

	const set = (await RobotArmSet.findOne({ number: 1 }).select('_id name controls').lean()) as { _id: string; name: string; controls?: Control[] } | null;
	console.log(`Mode: ${APPLY ? 'APPLY' : 'report only (pass --apply to write)'}`);
	if (!set) {
		console.log('No Robot Arm Set 1. Nothing to do.');
		return;
	}
	const old = set.controls ?? [];
	const next = old.map((c) => {
		const pin = typeof c.gpio === 'number' ? physicalPinOf(c.gpio) : null;
		return pin != null && c.pin !== pin ? { ...c, pin } : c;
	});
	console.log(`Set 1: ${set._id} (${set.name})`);
	for (let i = 0; i < old.length; i++) {
		const a = old[i];
		const b = next[i];
		const what = a.pin === b.pin ? 'unchanged' : `pin ${a.pin ?? 'empty'} -> ${b.pin}`;
		console.log(`  ${a.kind.padEnd(9)} ${a.name.padEnd(16)} GPIO ${String(a.gpio ?? '-').padEnd(3)} ${what}`);
	}
	const changed = next.some((c, i) => c.pin !== old[i].pin);
	if (!changed) {
		console.log('Nothing to change.');
		return;
	}
	if (!APPLY) {
		console.log('Would update robot_arm_sets controls and write 1 audit_log row.');
		return;
	}
	await RobotArmSet.updateOne({ _id: set._id }, { $set: { controls: next, updatedBy: { _id: 'system', username: 'set-robot-arm-set-controls' } } });
	await AuditLog.create({
		_id: generateId(),
		tableName: 'robot_arm_sets',
		recordId: set._id,
		action: 'UPDATE',
		oldData: { controls: old },
		newData: { controls: next },
		changedFields: ['controls'],
		changedBy: 'set-robot-arm-set-controls'
	});
	console.log('Updated.');
}

main()
	.catch((err) => {
		console.error(err instanceof Error ? err.message : err);
		process.exitCode = 1;
	})
	.finally(() => mongoose.disconnect());

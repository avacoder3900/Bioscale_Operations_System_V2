/**
 * Per-Set robot control (2026-12-11, Floor Write API wave 2): where a Robot Arm Set's arm and
 * Opentron may be moved from ($lib/server/robot-control.ts). No Vercel setting, no deploy.
 *
 *   npx tsx --tsconfig tsconfig.json scripts/robot-control-mode.ts --set 1 --mode floor            # report
 *   npx tsx --tsconfig tsconfig.json scripts/robot-control-mode.ts --set 1 --mode floor --apply    # write
 *   npx tsx --tsconfig tsconfig.json scripts/robot-control-mode.ts --set 1 --mode anywhere --apply # back
 *
 * --set is the Set's number (or its _id). Report mode (default) changes nothing. --apply sets
 * robotControl on that one Set, plus one AuditLog row. 'floor' takes hold within 5 minutes (the
 * Set cache); 'anywhere' within 10 s, because every refusal re-reads the Set first.
 *
 * 'floor': every move of that Set's arm or Opentron from anywhere but the floor server (the lab
 * Mac, BIMS_ROLE=floor) is refused with "Robot Control Is On The Floor", while the floor is
 * alive (its heartbeat under 90 s old). A silent floor lets control work from anywhere again.
 * Stop, Torque Off and conveyor Force Off always work.
 * Pages keep showing status and video. Never builds indexes.
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import { AuditLog, RobotArmSet } from '../src/lib/server/db/models/index.js';
import { generateId } from '../src/lib/server/db/utils.js';

const argv = process.argv.slice(2);
const APPLY = argv.includes('--apply');

function arg(name: string): string | null {
	const i = argv.indexOf(name);
	return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

type Mode = 'anywhere' | 'floor';
type SetRow = { _id: string; number: number; name: string; opentron?: { robotId?: string; name?: string | null }; robotControl?: string | null };

async function main() {
	const setArg = arg('--set');
	const mode = arg('--mode') as Mode | null;
	if (!setArg) throw new Error('pick the Set: --set <number or setId>');
	if (mode !== 'anywhere' && mode !== 'floor') throw new Error("--mode must be 'anywhere' or 'floor'");
	const filter = /^\d+$/.test(setArg) ? { number: Number(setArg) } : { _id: setArg };

	const uri = process.env.MONGODB_URI;
	if (!uri) throw new Error('MONGODB_URI not set');
	// Never build indexes or collections implicitly: ensure-indexes.ts does that on purpose.
	await mongoose.connect(uri, { autoIndex: false, autoCreate: false });

	const set = (await RobotArmSet.findOne(filter).select('_id number name opentron robotControl').lean()) as SetRow | null;
	if (!set) throw new Error(`no Robot Arm Set matches ${JSON.stringify(filter)}`);
	const current: Mode = set.robotControl === 'floor' ? 'floor' : 'anywhere';
	console.log(`Set ${set.number} "${set.name}" (${set._id}), Opentron ${set.opentron?.name ?? set.opentron?.robotId ?? '?'}`);
	console.log(`  current robot control: ${current}${set.robotControl ? '' : ' (not set)'}`);
	console.log(`  new robot control:     ${mode}`);
	if (current === mode) {
		console.log('The Set already has this robot control; nothing to do.');
		return;
	}
	console.log(
		mode === 'floor'
			? '  effect: moves of this arm and Opentron only from the floor server; Vercel shows status and video; Stop works anywhere'
			: '  effect: moves of this arm and Opentron from any BIMS again'
	);
	if (!APPLY) {
		console.log('Report only. Run with --apply to write it.');
		return;
	}

	// robotControl: null also matches a row written before the field existed.
	const res = await RobotArmSet.updateOne({ _id: set._id, robotControl: set.robotControl ?? null }, { $set: { robotControl: mode } });
	if (res.modifiedCount !== 1) throw new Error('the Set changed while this ran; nothing written, run it again');
	await AuditLog.create({
		_id: generateId(),
		tableName: 'robot_arm_sets',
		recordId: set._id,
		action: 'robot_control.set',
		oldData: { robotControl: set.robotControl ?? null },
		newData: { robotControl: mode },
		changedAt: new Date(),
		changedBy: 'scripts/robot-control-mode.ts',
		reason: mode === 'floor' ? 'Robot control on the floor: moves only from the floor server, Stop from anywhere' : 'Robot control anywhere: moves from any BIMS'
	});
	console.log(`wrote robot control ${mode} to Set ${set.number}. BIMS instances take it within 5 minutes.`);
}

main()
	.catch((e) => {
		console.error(e instanceof Error ? e.message : e);
		process.exitCode = 1;
	})
	.finally(() => mongoose.disconnect());

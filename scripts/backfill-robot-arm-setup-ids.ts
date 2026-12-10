/**
 * Stamp setupId on the robot arm log rows written before Robot Arm Setups
 * existed (docs/agent/LINES-DESIGN.md, Step 4). Every such row is Setup 1's.
 *
 *   npx tsx --tsconfig tsconfig.json scripts/backfill-robot-arm-setup-ids.ts            # report only
 *   npx tsx --tsconfig tsconfig.json scripts/backfill-robot-arm-setup-ids.ts --apply    # write
 *
 * Needs Setup 1 in robot_arm_setups (scripts/seed-robot-arm-setup.ts) to write;
 * the report runs without it.
 *
 * Which rows:
 *   robot_arm_moves        rows with no robot (arm, GPIO, video, link rows without one) and rows of
 *                          Setup 1's OT-2. Rows of another OT-2 stay unstamped: that OT-2 has no arm.
 *   robot_arm_changes, robot_arm_chute_scans, robot_arm_test_runs, robot_arm_verified_runs
 *                          every row.
 * Only rows with no setupId are touched, and only setupId is set, so a re-run
 * (or a run racing new writes, which stamp themselves) changes nothing twice.
 * Batches of 1,000 by _id.
 *
 * robot_arm_moves, robot_arm_changes and robot_arm_test_runs are immutable logs
 * (applyImmutableMiddleware blocks Mongoose updates). This script writes through
 * the driver on purpose: adding setupId is the one change Step 4 allows; no
 * other field is ever written.
 *
 * Run scripts/ensure-indexes.ts (report, then --apply) for the setupId indexes;
 * build robot_arm_moves' in a quiet hour.
 */
import 'dotenv/config';
import mongoose from 'mongoose';

const APPLY = process.argv.includes('--apply');
const BATCH = 1000;

interface Setup {
	_id: string;
	number: number;
	name: string;
	robotId: string;
}

const NO_SETUP = { $or: [{ setupId: { $exists: false } }, { setupId: null }] };

function plan(robotId: string | null): { collection: string; filter: Record<string, unknown>; other?: Record<string, unknown> }[] {
	const mine = robotId ? [{ robot: null }, { 'robot._id': robotId }] : [{ robot: null }];
	return [
		{
			collection: 'robot_arm_moves',
			filter: { $and: [NO_SETUP, { $or: mine }] },
			// Rows of another OT-2, left as they are.
			other: { $and: [NO_SETUP, { robot: { $ne: null } }, ...(robotId ? [{ 'robot._id': { $ne: robotId } }] : [])] }
		},
		{ collection: 'robot_arm_changes', filter: NO_SETUP },
		{ collection: 'robot_arm_chute_scans', filter: NO_SETUP },
		{ collection: 'robot_arm_test_runs', filter: NO_SETUP },
		{ collection: 'robot_arm_verified_runs', filter: NO_SETUP }
	];
}

async function main() {
	const uri = process.env.MONGODB_URI;
	if (!uri) throw new Error('MONGODB_URI not set');
	await mongoose.connect(uri);
	const db = mongoose.connection.db!;

	const setup = (await db
		.collection('robot_arm_setups')
		.find({ active: { $ne: false } })
		.project({ number: 1, name: 1, robotId: 1 })
		.sort({ number: 1 })
		.limit(1)
		.next()) as unknown as Setup | null;

	// Before the seed, preview with the OT-2 the seed would use (the arm settings' robot).
	const settings = setup ? null : ((await db.collection('arm_wax_fill_settings').findOne({ _id: 'default' as never }, { projection: { robotId: 1 } })) as { robotId?: string } | null);
	const robotId = setup?.robotId ?? settings?.robotId ?? null;

	console.log(`Mode: ${APPLY ? 'APPLY' : 'report only (pass --apply to write)'}`);
	console.log(
		setup
			? `Setup 1: ${setup._id} (${setup.name}, robot ${setup.robotId})`
			: `Setup 1: none yet (run scripts/seed-robot-arm-setup.ts first); counts for robot ${robotId ?? 'none'} from the arm settings`
	);
	if (APPLY && !setup) throw new Error('No Robot Arm Setup to stamp: seed Setup 1 first');

	for (const p of plan(robotId)) {
		const coll = db.collection(p.collection);
		const total = await coll.estimatedDocumentCount();
		const missing = await coll.countDocuments(p.filter);
		const other = p.other ? await coll.countDocuments(p.other) : 0;
		let stamped = 0;
		if (APPLY && setup && missing) {
			for (;;) {
				const ids = (await coll.find(p.filter).project({ _id: 1 }).sort({ _id: 1 }).limit(BATCH).toArray()).map((d) => d._id);
				if (!ids.length) break;
				const r = await coll.updateMany({ _id: { $in: ids }, ...NO_SETUP }, { $set: { setupId: setup._id } });
				stamped += r.modifiedCount;
				if (!r.modifiedCount) break;
			}
		}
		const left = APPLY && setup ? await coll.countDocuments(p.filter) : missing;
		console.log(
			`  ${p.collection.padEnd(24)} rows ~${String(total).padStart(8)}  unstamped ${String(missing).padStart(8)}` +
				(p.other ? `  other OT-2 (left) ${other}` : '') +
				(APPLY ? `  stamped ${stamped}  still unstamped ${left}` : `  would stamp ${setup ? missing : '(after seed)'}`)
		);
	}
}

main()
	.catch((err) => {
		console.error(err instanceof Error ? err.message : err);
		process.exitCode = 1;
	})
	.finally(() => mongoose.disconnect());

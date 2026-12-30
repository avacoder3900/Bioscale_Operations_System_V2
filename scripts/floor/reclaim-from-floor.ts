/**
 * Reclaim From Floor (LOCAL-FIRST-1-C Phase 3): take a run back from a floor
 * server, for example when the floor server is dead and will not come back.
 *
 *   npx tsx --tsconfig tsconfig.json scripts/floor/reclaim-from-floor.ts                              # list leases a floor holds
 *   npx tsx --tsconfig tsconfig.json scripts/floor/reclaim-from-floor.ts --run <runId>                # show one
 *   npx tsx --tsconfig tsconfig.json scripts/floor/reclaim-from-floor.ts --run <runId> --reason "..." --by <username> --apply
 *
 * The same steps as reclaimFromFloor (src/lib/server/floor/cloud-leases.ts), which
 * a future Reclaim From Floor button would call: the lease goes to the cloud at
 * epoch + 1 (every later floor change under the old epoch is parked, never
 * applied), the run's floorHeld copy is cleared, pending office requests for the
 * run are closed, and an audit row keeps the reason. The floor drops the run at
 * its next request poll. The run itself is not ended: use Stop or Recover in BIMS.
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import { nanoid } from 'nanoid';

const arg = (name: string): string | null => {
	const i = process.argv.indexOf(name);
	return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : null;
};
const APPLY = process.argv.includes('--apply');

async function main() {
	const uri = process.env.MONGODB_URI;
	if (!uri) throw new Error('MONGODB_URI not set');
	await mongoose.connect(uri);
	const db = mongoose.connection.db!;
	const leases = db.collection<{ _id: string; [k: string]: any }>('floor_leases');
	const runId = arg('--run');
	if (!runId) {
		const held = await leases.find({ owner: { $regex: '^floor:' } }).sort({ grantedAt: -1 }).limit(100).toArray();
		console.log(held.length ? held.map((l) => `${l._id}  ${l.owner}  epoch ${l.epoch}  granted ${l.grantedAt?.toISOString?.() ?? ''}`).join('\n') : 'No leases held by a floor.');
		return;
	}
	if (!/^[A-Za-z0-9_-]{1,64}$/.test(runId)) throw new Error('Unknown run id');
	const scope = `run:${runId}`;
	const cur = await leases.findOne({ _id: scope });
	const run = await db.collection<{ _id: string; [k: string]: any }>('step_program_runs').findOne({ _id: runId }, { projection: { status: 1, floorHeld: 1 } });
	console.log('Lease:', cur ? { owner: cur.owner, epoch: cur.epoch, releasedBy: cur.releasedBy ?? null } : null);
	console.log('Run:', run ? { status: run.status, floorHeld: run.floorHeld ?? null } : null);
	if (!cur) throw new Error('No Lease');
	if (!String(cur.owner).startsWith('floor:')) throw new Error('Not Held By A Floor');
	const reason = (arg('--reason') ?? '').trim().slice(0, 500);
	const by = (arg('--by') ?? '').trim();
	if (!APPLY) {
		console.log('Report only. Add --reason "..." --by <username> --apply to reclaim.');
		return;
	}
	if (!reason) throw new Error('Reason Required');
	if (!by) throw new Error('--by <username> Required');
	const user = await db.collection<{ _id: string; [k: string]: any }>('users').findOne({ username: by }, { projection: { _id: 1, username: 1 } });
	if (!user) throw new Error(`No user ${by}`);
	const now = new Date();
	const ref = { _id: String(user._id), username: String(user.username) };
	const r = await leases.updateOne(
		{ _id: scope, owner: cur.owner, epoch: cur.epoch },
		{ $set: { owner: 'cloud', releasedAt: now, releasedBy: 'reclaim', reclaim: { by: ref, reason, at: now }, updatedAt: now }, $inc: { epoch: 1 } }
	);
	if (!r.modifiedCount) throw new Error('Lease Changed, Try Again');
	await db.collection<{ _id: string }>('step_program_runs').updateOne({ _id: runId }, { $set: { floorHeld: null } });
	await db.collection('floor_requests').updateMany({ scope, status: 'pending' }, { $set: { status: 'done', result: 'Reclaimed', doneAt: now } });
	const epoch = Number(cur.epoch) + 1;
	await db.collection<{ _id: string }>('audit_log').insertOne({
		_id: nanoid(),
		tableName: 'floor_leases',
		recordId: scope,
		action: 'floor.reclaim',
		newData: { from: cur.owner, oldEpoch: Number(cur.epoch), epoch, reason, userId: ref._id, via: 'script' },
		changedAt: now,
		changedBy: ref.username
	});
	console.log(`Reclaimed ${scope} from ${cur.owner}: epoch ${epoch}.`);
}

main()
	.catch((e) => {
		console.error(e instanceof Error ? e.message : e);
		process.exitCode = 1;
	})
	.finally(() => mongoose.disconnect());

/**
 * Per-Pi keys (ROBOT-ARM-SETS-DESIGN Step 5, 2026-12-10): write a Pi's PUBLIC key to its Robot Arm Set,
 * so BIMS knows which Pi is calling ($lib/server/arm-pi-auth.ts).
 *
 * The usual way: the Pi makes its own key (services/robot-arm/scripts/install_arm_identity.py),
 * the private half never leaves the Pi, and the installer prints this command:
 *
 *   npx tsx --tsconfig tsconfig.json scripts/arm-pi-device-key.ts --device robot-arm-pi --public-key <base64>            # report
 *   npx tsx --tsconfig tsconfig.json scripts/arm-pi-device-key.ts --device robot-arm-pi --public-key <base64> --apply    # write
 *
 * Pick the Set with --device <armPi.deviceId>, --set <setId> or --number <n>.
 *
 * Or make the key here (a Pi that cannot run the installer yet):
 *
 *   ... scripts/arm-pi-device-key.ts --number 2 --generate --out <file>
 *
 * writes the private seed to <file> (refuses an existing file; mode 0600) for copying to the Pi
 * as ~/robot-arm/.arm_device_key, then delete <file>. The seed is never printed.
 *
 * Report mode (default) changes nothing. --apply sets armPi.publicKey, armPi.keyId and
 * armPi.keySetAt on that one Set, plus one AuditLog row. A Set that already has a different key
 * is refused unless --replace (rotation: the old key stops working within 5 minutes). A key
 * already on another Set is always refused. BIMS instances pick the key up within 5 minutes
 * (an unknown key id re-reads at most every 30 s); no deploy needed. Never builds indexes.
 */
import 'dotenv/config';
import { writeFileSync } from 'node:fs';
import mongoose from 'mongoose';
import { AuditLog, RobotArmSet } from '../src/lib/server/db/models/index.js';
import { generateId } from '../src/lib/server/db/utils.js';
import { armKeyIdFor } from '../src/lib/server/arm-signing.js';
import { generateArmPiKeyPair, parseArmPiPublicKey } from '../src/lib/server/arm-pi-keys.js';

const argv = process.argv.slice(2);
const APPLY = argv.includes('--apply');
const REPLACE = argv.includes('--replace');
const GENERATE = argv.includes('--generate');

function arg(name: string): string | null {
	const i = argv.indexOf(name);
	return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

type SetRow = { _id: string; number: number; name: string; armPi: { deviceId: string; publicKey?: string | null; keyId?: string | null } };

async function main() {
	const setId = arg('--set');
	const device = arg('--device');
	const number = arg('--number');
	const filter = setId ? { _id: setId } : device ? { 'armPi.deviceId': device } : number ? { number: Number(number) } : null;
	if (!filter) throw new Error('pick the Set: --device <armPi.deviceId>, --set <setId> or --number <n>');

	let publicKey = arg('--public-key');
	const out = arg('--out');
	if (GENERATE && publicKey) throw new Error('--generate makes its own key; leave out --public-key');
	if (GENERATE && !out) throw new Error('--generate needs --out <file> for the private seed (copied to the Pi, then deleted here)');
	if (!GENERATE && !publicKey) throw new Error('--public-key <base64> (printed by install_arm_identity.py) or --generate --out <file> is required');
	if (publicKey && !parseArmPiPublicKey(publicKey)) throw new Error('--public-key is not a base64 32-byte Ed25519 public key');

	const uri = process.env.MONGODB_URI;
	if (!uri) throw new Error('MONGODB_URI not set');
	// Never build indexes or collections implicitly: ensure-indexes.ts does that on purpose.
	await mongoose.connect(uri, { autoIndex: false, autoCreate: false });

	const set = (await RobotArmSet.findOne(filter).select('_id number name armPi.deviceId armPi.publicKey armPi.keyId').lean()) as SetRow | null;
	if (!set) throw new Error(`no Robot Arm Set matches ${JSON.stringify(filter)}`);
	const keyId = publicKey ? armKeyIdFor(parseArmPiPublicKey(publicKey)!) : null;
	console.log(`Set ${set.number} "${set.name}" (${set._id}), Pi deviceId ${set.armPi.deviceId}`);
	console.log(`  current key: ${set.armPi.keyId ?? 'none (the Pi uses the shared key)'}`);
	console.log(`  new key:     ${keyId ? `${keyId}  ${publicKey}` : 'generated on --apply'}`);

	if (keyId && set.armPi.keyId === keyId && set.armPi.publicKey === publicKey) {
		console.log('This key is already on the Set; nothing to do.');
		return;
	}
	if (set.armPi.publicKey && !REPLACE) {
		throw new Error('the Set already has a key; --replace to rotate it (the old key stops working within 5 minutes)');
	}
	if (keyId) {
		const other = (await RobotArmSet.findOne({ _id: { $ne: set._id }, 'armPi.keyId': keyId }).select('number').lean()) as { number: number } | null;
		if (other) throw new Error(`that key is already Set ${other.number}'s; every Pi needs its own key`);
	}
	if (!APPLY) {
		console.log(GENERATE ? `Report only. --apply writes a new private seed to ${out} and its public key to the Set.` : 'Report only. Run with --apply to write it.');
		return;
	}

	let newKeyId = keyId;
	if (GENERATE) {
		const pair = generateArmPiKeyPair();
		// flag 'wx': never overwrite a file. The seed is written, never printed.
		writeFileSync(out!, pair.seed + '\n', { flag: 'wx', mode: 0o600 });
		console.log(`wrote the private seed to ${out}: copy it to the Pi as ~/robot-arm/.arm_device_key (mode 0600), then delete it here`);
		publicKey = pair.publicKey;
		newKeyId = pair.keyId;
	}

	const now = new Date();
	const res = await RobotArmSet.updateOne(
		{ _id: set._id, 'armPi.keyId': set.armPi.keyId ?? null },
		{ $set: { 'armPi.publicKey': publicKey, 'armPi.keyId': newKeyId, 'armPi.keySetAt': now } }
	);
	if (res.modifiedCount !== 1) throw new Error('the Set changed while this ran; nothing written, run it again');
	await AuditLog.create({
		_id: generateId(),
		tableName: 'robot_arm_sets',
		recordId: set._id,
		action: set.armPi.publicKey ? 'arm_pi_key.rotate' : 'arm_pi_key.set',
		oldData: { keyId: set.armPi.keyId ?? null, publicKey: set.armPi.publicKey ?? null },
		newData: { keyId: newKeyId, publicKey, deviceId: set.armPi.deviceId },
		changedAt: now,
		changedBy: 'scripts/arm-pi-device-key.ts',
		reason: 'Per-Pi keys: this Pi signs its calls to BIMS'
	});
	console.log(`wrote key ${newKeyId} to Set ${set.number}. BIMS instances take it within 5 minutes.`);
}

main()
	.catch((e) => {
		console.error(e instanceof Error ? e.message : e);
		process.exitCode = 1;
	})
	.finally(() => mongoose.disconnect());

/**
 * Per-Set arm Pi auth mode (2026-12-11): whether BIMS takes the shared key from a Set's Pi
 * or only its own signature ($lib/server/arm-pi-auth.ts). No Vercel setting, no deploy.
 *
 *   npx tsx --tsconfig tsconfig.json scripts/arm-pi-auth-mode.ts --set 1 --mode signed            # report
 *   npx tsx --tsconfig tsconfig.json scripts/arm-pi-auth-mode.ts --set 1 --mode signed --apply    # write
 *   npx tsx --tsconfig tsconfig.json scripts/arm-pi-auth-mode.ts --set 1 --mode either --apply    # back
 *
 * --set is the Set's number (or its _id). Report mode (default) changes nothing. --apply sets
 * armPi.authMode on that one Set, plus one AuditLog row. BIMS instances take it within
 * 5 minutes (the Set list cache). The env ARM_PI_AUTH_MODE, when set, still wins.
 *
 * 'signed' is refused while the Set has no public key (its Pi could not get in at all).
 * Before 'signed' on Set 1: no `[arm-pi-auth] signature refused` lines in the BIMS logs,
 * and every Pi caller signs (services/robot-arm/PI_IDENTITY.md). Never builds indexes.
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import { AuditLog, RobotArmSet } from '../src/lib/server/db/models/index.js';
import { generateId } from '../src/lib/server/db/utils.js';
import type { ArmPiAuthMode } from '../src/lib/server/arm-pi-keys.js';

const argv = process.argv.slice(2);
const APPLY = argv.includes('--apply');

function arg(name: string): string | null {
	const i = argv.indexOf(name);
	return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

type SetRow = { _id: string; number: number; name: string; armPi: { deviceId: string; publicKey?: string | null; keyId?: string | null; authMode?: string | null } };

async function main() {
	const setArg = arg('--set');
	const mode = arg('--mode') as ArmPiAuthMode | null;
	if (!setArg) throw new Error('pick the Set: --set <number or setId>');
	if (mode !== 'either' && mode !== 'signed') throw new Error("--mode must be 'either' or 'signed'");
	const filter = /^\d+$/.test(setArg) ? { number: Number(setArg) } : { _id: setArg };

	const uri = process.env.MONGODB_URI;
	if (!uri) throw new Error('MONGODB_URI not set');
	// Never build indexes or collections implicitly: ensure-indexes.ts does that on purpose.
	await mongoose.connect(uri, { autoIndex: false, autoCreate: false });

	const set = (await RobotArmSet.findOne(filter).select('_id number name armPi.deviceId armPi.publicKey armPi.keyId armPi.authMode').lean()) as SetRow | null;
	if (!set) throw new Error(`no Robot Arm Set matches ${JSON.stringify(filter)}`);
	const current = set.armPi.authMode === 'signed' ? 'signed' : 'either';
	console.log(`Set ${set.number} "${set.name}" (${set._id}), Pi deviceId ${set.armPi.deviceId}`);
	console.log(`  Pi key:       ${set.armPi.keyId ?? 'none'}`);
	console.log(`  current mode: ${current}${set.armPi.authMode ? '' : ' (not set)'}`);
	console.log(`  new mode:     ${mode}`);
	const envMode = (process.env.ARM_PI_AUTH_MODE ?? '').trim();
	if (envMode) console.log(`  note: ARM_PI_AUTH_MODE=${envMode} in this .env; where BIMS runs with it set, it wins over the Set`);

	if (current === mode) {
		console.log('The Set already has this mode; nothing to do.');
		return;
	}
	if (mode === 'signed' && !set.armPi.publicKey) {
		throw new Error("the Set has no Pi public key (scripts/arm-pi-device-key.ts first): in mode signed its Pi could not get in");
	}
	if (!APPLY) {
		console.log('Report only. Run with --apply to write it.');
		return;
	}

	const now = new Date();
	const res = await RobotArmSet.updateOne(
		{ _id: set._id, 'armPi.authMode': set.armPi.authMode ?? null },
		{ $set: { 'armPi.authMode': mode } }
	);
	if (res.modifiedCount !== 1) throw new Error('the Set changed while this ran; nothing written, run it again');
	await AuditLog.create({
		_id: generateId(),
		tableName: 'robot_arm_sets',
		recordId: set._id,
		action: 'arm_pi_auth_mode.set',
		oldData: { authMode: set.armPi.authMode ?? null },
		newData: { authMode: mode, deviceId: set.armPi.deviceId },
		changedAt: now,
		changedBy: 'scripts/arm-pi-auth-mode.ts',
		reason: mode === 'signed' ? "Signed only: BIMS refuses this Set's Pi calls without a valid signature" : "Either: BIMS takes this Set's Pi signature or the shared key"
	});
	console.log(`wrote mode ${mode} to Set ${set.number}. BIMS instances take it within 5 minutes.`);
}

main()
	.catch((e) => {
		console.error(e instanceof Error ? e.message : e);
		process.exitCode = 1;
	})
	.finally(() => mongoose.disconnect());

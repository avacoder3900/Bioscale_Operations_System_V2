/**
 * ARM-SIGN-1 (2026-12-10): create BIMS's Ed25519 key for signing arm Pi calls.
 *
 *   npx tsx --tsconfig tsconfig.json scripts/arm-signing-key.ts            # report only
 *   npx tsx --tsconfig tsconfig.json scripts/arm-signing-key.ts --apply    # create it (once)
 *
 * Report: says whether bims_signing_keys/arm-pi exists and prints its key id and
 * PUBLIC key (not secret) as the line to put in each Pi's ~/robot-arm/.env.
 * --apply: generates a key pair and inserts it, insert-only: an existing key is
 * never overwritten (rotation is a deliberate, separate step). One AuditLog row.
 * The private key is never printed or logged.
 *
 * BIMS instances pick a new key up within 5 minutes (a missing key is
 * re-checked at most that often); no redeploy needed.
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import { BimsSigningKey } from '../src/lib/server/db/models/bims-signing-key.js';
import { AuditLog } from '../src/lib/server/db/models/index.js';
import { generateId } from '../src/lib/server/db/utils.js';
import { ARM_SIGNING_KEY_DOC_ID, generateArmSigningKeyPair } from '../src/lib/server/arm-signing.js';

const APPLY = process.argv.includes('--apply');

function printPublic(doc: { keyId: string; publicKey: string }) {
	console.log(`key id:     ${doc.keyId}`);
	console.log(`public key: ${doc.publicKey}`);
	console.log('');
	console.log('For each arm Pi, in ~/robot-arm/.env:');
	console.log(`  BIMS_SIGNING_PUBLIC_KEYS=${doc.publicKey}`);
}

async function main() {
	const uri = process.env.MONGODB_URI;
	if (!uri) throw new Error('MONGODB_URI not set');
	await mongoose.connect(uri);

	const existing = (await BimsSigningKey.findById(ARM_SIGNING_KEY_DOC_ID).select('keyId publicKey createdAt').lean()) as {
		keyId: string;
		publicKey: string;
		createdAt?: Date;
	} | null;
	if (existing) {
		console.log(`bims_signing_keys/${ARM_SIGNING_KEY_DOC_ID} exists (created ${existing.createdAt?.toISOString() ?? '?'}); nothing to do.`);
		printPublic(existing);
		return;
	}
	if (!APPLY) {
		console.log(`bims_signing_keys/${ARM_SIGNING_KEY_DOC_ID} does not exist. Run with --apply to create it.`);
		return;
	}

	const pair = generateArmSigningKeyPair();
	const now = new Date();
	// insertOne, not an upsert: a concurrent run cannot replace a key Pis already trust.
	await BimsSigningKey.create({
		_id: ARM_SIGNING_KEY_DOC_ID,
		algorithm: 'ed25519',
		keyId: pair.keyId,
		publicKey: pair.publicKey,
		privateKeyPkcs8: pair.privateKeyPkcs8,
		createdAt: now,
		createdBy: 'scripts/arm-signing-key.ts'
	});
	await AuditLog.create({
		_id: generateId(),
		tableName: 'bims_signing_keys',
		recordId: ARM_SIGNING_KEY_DOC_ID,
		action: 'arm_signing_key.create',
		newData: { keyId: pair.keyId, publicKey: pair.publicKey, algorithm: 'ed25519' },
		changedAt: now,
		changedBy: 'scripts/arm-signing-key.ts',
		reason: 'ARM-SIGN-1: BIMS signs every arm Pi call'
	});
	console.log(`created bims_signing_keys/${ARM_SIGNING_KEY_DOC_ID}`);
	printPublic(pair);
}

main()
	.catch((e) => {
		console.error(e instanceof Error ? e.message : e);
		process.exitCode = 1;
	})
	.finally(() => mongoose.disconnect());

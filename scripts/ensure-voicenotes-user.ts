/**
 * Hub PRD 06 §5.4 / rollout step 2 — the `voicenotes` service user.
 *
 * The shared Voicenotes account's webhook key (`voicenotes:<secret>` in
 * VOICENOTES_WEBHOOK_KEYS) belongs to this user. First name "Voice", last name
 * "Notes", active, no roles, and a password hash that matches no password, so
 * nobody can sign in as it. It never appears in rosters, metrics or the
 * check-in grid (the Voice package filters it by username).
 *
 * Dry-run by default. APPLY=1 writes. Idempotent.
 *
 *   npx tsx --tsconfig tsconfig.json scripts/ensure-voicenotes-user.ts
 *   APPLY=1 npx tsx --tsconfig tsconfig.json scripts/ensure-voicenotes-user.ts
 */
import * as dotenv from 'dotenv';
dotenv.config();
import mongoose from 'mongoose';
import { connectDB, User, AuditLog, generateId } from '../src/lib/server/db';

const APPLY = process.env.APPLY === '1';
const USERNAME = 'voicenotes';

async function main() {
	await connectDB();
	const existing: any = await User.findOne({ username: USERNAME }).select('_id username isActive roles').lean();
	if (existing) {
		const fine = existing.isActive !== false && !(existing.roles ?? []).length;
		console.log(`'${USERNAME}' exists (${existing._id})${fine ? ' — nothing to do' : ' — but it is inactive or has roles; fix that by hand'}`);
		return;
	}
	console.log(`'${USERNAME}' is missing; mode = ${APPLY ? 'APPLY' : 'dry-run'}`);
	if (!APPLY) return;
	const _id = generateId();
	const now = new Date();
	// Written through the driver: the service user has no real password to hash.
	await User.collection.insertOne({
		_id,
		username: USERNAME,
		firstName: 'Voice',
		lastName: 'Notes',
		passwordHash: '!',
		isActive: true,
		roles: [],
		roleHistory: [],
		createdAt: now,
		updatedAt: now
	} as any);
	await AuditLog.create({
		_id: generateId(),
		tableName: 'users',
		recordId: _id,
		action: 'INSERT',
		newData: { username: USERNAME, service: true },
		reason: 'Hub PRD 06: service user for the shared Voicenotes webhook key',
		changedBy: 'ensure-voicenotes-user',
		changedAt: now
	});
	console.log(`created '${USERNAME}' (${_id}). Add  voicenotes:<secret>  to VOICENOTES_WEBHOOK_KEYS.`);
}

main()
	.catch((e) => {
		console.error(e);
		process.exitCode = 1;
	})
	.finally(() => mongoose.disconnect());

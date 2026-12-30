/**
 * Hub PRD 06 §10 step 1 — backfill voice_memos stored before the hub.
 *
 * For every memo that lacks them:
 *   wordCount            transcript.trim().split(/\s+/).length, 0 when empty
 *   effects.status       'skipped' (old notes never ran an effect, and must not start one now)
 *   effects.kind         the memo's kind
 *   matchedBy / kind     left alone when valid; a memo with no kind becomes 'unsorted' / 'none'
 *   createdTaskIds, tasksCreated, needsPerson, staleAfterEffects   their defaults
 *
 * Nothing else is touched; a memo that already has a value keeps it.
 * Dry-run by default. APPLY=1 writes. Idempotent.
 *
 *   npx tsx --tsconfig tsconfig.json scripts/backfill-voice-word-counts.ts
 *   APPLY=1 npx tsx --tsconfig tsconfig.json scripts/backfill-voice-word-counts.ts
 */
import * as dotenv from 'dotenv';
dotenv.config();
import mongoose from 'mongoose';
import { connectDB, VoiceMemo, AuditLog, generateId } from '../src/lib/server/db';
import { backfillPatch } from '../src/lib/server/voice-memos/backfill';

const APPLY = process.env.APPLY === '1';

async function main() {
	await connectDB();
	const memos: any[] = await VoiceMemo.find({})
		.select('_id kind matchedBy transcript wordCount effects createdTaskIds tasksCreated needsPerson staleAfterEffects')
		.lean();
	console.log(`${memos.length} voice memo(s); mode = ${APPLY ? 'APPLY' : 'dry-run'}`);
	let changed = 0;
	for (const m of memos) {
		const set = backfillPatch(m);
		if (!set) continue;
		changed++;
		console.log(`  ${APPLY ? 'set ' : 'would set'} ${m._id}  ${JSON.stringify(set)}`);
		// The driver, not Mongoose: timestamps must not move (updatedAt drives the stuck-effect check).
		if (APPLY) await VoiceMemo.collection.updateOne({ _id: m._id }, { $set: set });
	}
	if (APPLY && changed) {
		await AuditLog.create({
			_id: generateId(),
			tableName: 'voice_memos',
			recordId: 'backfill',
			action: 'UPDATE',
			newData: { event: 'backfill-voice-word-counts', memos: changed },
			reason: 'Hub PRD 06 §10: wordCount and effects.status backfill',
			changedBy: 'backfill-voice-word-counts',
			changedAt: new Date()
		});
	}
	console.log(`${changed} memo(s) ${APPLY ? 'updated' : 'would change'}; ${memos.length - changed} already complete.`);
}

main()
	.catch((e) => {
		console.error(e);
		process.exitCode = 1;
	})
	.finally(() => mongoose.disconnect());

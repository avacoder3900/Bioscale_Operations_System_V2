/**
 * Store the Sonic Fingerprint microphone and its calibration file in `sonic_microphones`
 * (2026-12-15: the Dayton iMM-6C CMM37247, the only microphone). Idempotent: an existing
 * record with the same serial and the same file (sha256) is left alone; a different file
 * for the same serial replaces the calibration and keeps the old one in `history`.
 *
 *   npx tsx scripts/sonic-microphone-seed.ts <calibration.txt> [--env <path to .env>]
 *
 * Every recording uploaded on or after `inServiceFrom` (2026-12-09, the first overnight
 * iMM-6C run) is analyzed with this calibration.
 */
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import mongoose from 'mongoose';
import * as dotenv from 'dotenv';
import { nanoid } from 'nanoid';
import { parseCalibrationFile, sha256 } from '../src/lib/server/sonic/calibration';

const args = process.argv.slice(2);
const file = args[0];
const envAt = args.indexOf('--env');
dotenv.config(envAt >= 0 ? { path: args[envAt + 1] } : undefined);
if (!file) throw new Error('usage: npx tsx scripts/sonic-microphone-seed.ts <calibration.txt> [--env <path>]');

const MIC = { brand: 'Dayton Audio', model: 'iMM-6C', serial: 'CMM37247', inServiceFrom: new Date('2026-12-09T06:00:00Z') };
const WHO = { _id: 'claude-code', username: 'claude-code' };

async function main() {
	const rawText = readFileSync(file, 'utf8');
	const curve = parseCalibrationFile(rawText);
	const hash = sha256(rawText);
	await mongoose.connect(process.env.MONGODB_URI!);
	const db = mongoose.connection.db!;
	const col = db.collection('sonic_microphones');
	const now = new Date();
	const calibration = {
		fileName: basename(file),
		rawText,
		sha256: hash,
		refHz: curve.refHz,
		sensitivityDb: curve.sensitivityDb,
		points: curve.points,
		uploadedBy: WHO,
		uploadedAt: now
	};
	const existing: any = await col.findOne({ serial: MIC.serial });
	if (existing?.calibration?.sha256 === hash) {
		console.log(`${MIC.model} ${MIC.serial} already stored with this file (${existing._id}); nothing to do.`);
	} else if (existing) {
		await col.updateOne({ _id: existing._id }, { $set: { calibration, isDefault: true }, $push: { history: existing.calibration } as any });
		await audit(existing._id, 'sonic_microphone_calibration_replaced', { serial: MIC.serial, sha256: hash }, { sha256: existing.calibration?.sha256 });
		console.log(`Replaced the calibration of ${MIC.serial} (${existing._id}).`);
	} else {
		const _id = nanoid(21);
		await col.updateMany({ isDefault: true }, { $set: { isDefault: false } });
		await col.insertOne({ _id: _id as any, ...MIC, isDefault: true, calibration, createdBy: WHO, createdAt: now });
		await audit(_id, 'sonic_microphone_created', { ...MIC, sha256: hash, points: curve.points.length, sensitivityDb: curve.sensitivityDb }, null);
		console.log(`Stored ${MIC.brand} ${MIC.model} ${MIC.serial} as ${_id}: ${curve.points.length} points, sensitivity ${curve.sensitivityDb} dB at ${curve.refHz} Hz.`);
	}
	await mongoose.disconnect();

	async function audit(recordId: string, action: string, newData: unknown, oldData: unknown) {
		await db.collection('audit_log').insertOne({
			_id: nanoid(21) as any,
			tableName: 'sonic_microphones',
			recordId,
			action,
			oldData,
			newData,
			changedBy: WHO.username,
			changedAt: new Date()
		});
	}
}

main().catch(async (err) => {
	console.error(err);
	await mongoose.disconnect().catch(() => {});
	process.exit(1);
});

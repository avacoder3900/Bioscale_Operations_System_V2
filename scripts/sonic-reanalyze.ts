/**
 * One-time re-analysis of Sonic recordings (2026-12-15): applies the iMM-6C calibration
 * and the automatic test window to recordings uploaded on or after --since. Runs the
 * same analyzeSession the page uses, one recording at a time, with no unit-journal lines.
 * Unusable recordings get a new fingerprint but keep their review. --window-only re-runs
 * only the step placement and anomaly check on the stored spectrogram (fast; a second pass
 * after a full one, so the measured step timeline comes from the new placements). A failed
 * recording is retried once.
 *
 *   npx tsx --tsconfig scripts/tsconfig.json scripts/sonic-reanalyze.ts --env <path to .env> [--since 2026-12-09T06:00:00Z] [--window-only] [--dry]
 */
import * as dotenv from 'dotenv';

const args = process.argv.slice(2);
const arg = (k: string) => {
	const i = args.indexOf(k);
	return i >= 0 ? args[i + 1] : undefined;
};
dotenv.config(arg('--env') ? { path: arg('--env') } : undefined);
const since = new Date(arg('--since') ?? '2026-12-09T06:00:00Z');
const dry = args.includes('--dry');
const windowOnly = args.includes('--window-only');
const WHO = { _id: 'claude-code', username: 'claude-code' };

async function main() {
	// Server modules read $env at import time: load them after dotenv.
	const { connectDB, ValidationSession, mongoose } = await import('../src/lib/server/db');
	const { analyzeSession } = await import('../src/lib/server/sonic/analyze');
	const { autoWindow } = await import('../src/lib/server/sonic/review');
	await connectDB();
	const rows = (await ValidationSession.find({ type: 'sonic', createdAt: { $gte: since } })
		.select('_id spuUdi createdAt results.rawData.fileName')
		.sort({ createdAt: 1 })
		.lean()) as any[];
	console.log(`${rows.length} recordings since ${since.toISOString()}${dry ? ' (dry run)' : ''}`);
	let ok = 0;
	const failed: string[] = [];
	for (let i = 0; i < rows.length; i++) {
		const r = rows[i];
		const tag = `[${i + 1}/${rows.length}] ${r.spuUdi} ${r.results?.[0]?.rawData?.fileName ?? ''} (${r._id})`;
		if (dry) {
			console.log(tag);
			continue;
		}
		const t = Date.now();
		try {
			const once = async () => {
				if (!windowOnly) return analyzeSession(r._id, WHO, undefined, { journal: false });
				await autoWindow(r._id, WHO, { journal: false });
				return { ok: true, error: null, windowError: null };
			};
			let res = await once().catch((err) => ({ ok: false, error: err instanceof Error ? err.message : String(err), windowError: null }));
			if (!res.ok) res = await once();
			if (res.ok) ok++;
			else failed.push(`${tag}: ${res.error}`);
			console.log(`${tag}: ${res.ok ? 'ok' : `FAILED ${res.error}`}${res.windowError ? ` (window: ${res.windowError})` : ''} ${((Date.now() - t) / 1000).toFixed(1)} s`);
		} catch (err) {
			failed.push(`${tag}: ${err instanceof Error ? err.message : String(err)}`);
			console.log(`${tag}: ERROR ${err instanceof Error ? err.message : String(err)}`);
		}
	}
	console.log(`\nDone: ${ok} analyzed, ${failed.length} failed.`);
	for (const f of failed) console.log(`  ${f}`);
	await mongoose.disconnect();
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});

/**
 * Re-analysis of Sonic recordings uploaded on or after --since: runs the same
 * analyzeSession the page's Re-Analyze uses (calibration, fingerprint, spectrogram and
 * the motion analysis), one recording at a time, with no unit-journal lines. Unusable
 * recordings get a new analysis but keep their review. A failed recording is retried once.
 * --ids a,b,c re-analyzes just those recordings instead.
 *
 *   npx tsx --tsconfig scripts/tsconfig.json scripts/sonic-reanalyze.ts --env <path to .env> [--since 2026-12-09T06:00:00Z | --ids a,b] [--dry]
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
const ids = arg('--ids')?.split(',').filter(Boolean);
const WHO = { _id: 'claude-code', username: 'claude-code' };

async function main() {
	// Server modules read $env at import time: load them after dotenv.
	const { connectDB, ValidationSession, mongoose } = await import('../src/lib/server/db');
	const { analyzeSession } = await import('../src/lib/server/sonic/analyze');
	await connectDB();
	const rows = (await ValidationSession.find(ids ? { type: 'sonic', _id: { $in: ids } } : { type: 'sonic', createdAt: { $gte: since } })
		.select('_id spuUdi createdAt results.rawData.fileName')
		.sort({ createdAt: 1 })
		.lean()) as any[];
	console.log(`${rows.length} recordings ${ids ? 'by id' : `since ${since.toISOString()}`}${dry ? ' (dry run)' : ''}`);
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
			const once = (): Promise<{ ok: boolean; error: string | null }> =>
				analyzeSession(r._id, WHO, undefined, { journal: false }).then((x) => ({ ok: x.ok, error: x.error }));
			let res = await once().catch((err) => ({ ok: false, error: err instanceof Error ? err.message : String(err) }));
			if (!res.ok) res = await once();
			if (res.ok) ok++;
			else failed.push(`${tag}: ${res.error}`);
			console.log(`${tag}: ${res.ok ? 'ok' : `FAILED ${res.error}`} ${((Date.now() - t) / 1000).toFixed(1)} s`);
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

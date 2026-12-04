/**
 * STEP-PROGRAM-1 §6.7 — export one real recorded robot-arm wax loop as the
 * golden fixture the Step Program compiler is compared against.
 *
 * READ-ONLY: this script only calls find / findOne / aggregate / countDocuments.
 * It never writes to the database.
 *
 *   npx tsx scripts/step-program/export-golden.ts                # pick per the spec
 *   npx tsx scripts/step-program/export-golden.ts <opentronsRunId>
 *   npx tsx scripts/step-program/export-golden.ts --list         # candidates only
 *
 * Pick rule (spec §6.7): a succeeded wax loop (not a rehearsal) whose OT-2
 * commands are in the Movement Log, with ≥ 2 carts; else the newest succeeded one.
 *
 * Writes src/lib/step-program/__fixtures__/golden-<runId>.json:
 *   commands            robot_arm_moves rows (device 'ot2', that runId), params, in seq order
 *   runTimeParameters   the WaxFillingRun's run-time parameter values
 *   decisions/barcodes  per cart, from the run's "ARM CART i FILLED|SKIPPED" comments (the loop's cycles when a comment is missing)
 *   duplicatedPauses    seqs where the log repeats a waitForResume in place of the command after it
 *   probe               the calibrator baseline and the adjust(s) from the comments
 *   labware             the labware definitions the run loaded (labware_definitions)
 */
import 'dotenv/config';
import { MongoClient, type Db } from 'mongodb';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = resolve(here, '../../src/lib/step-program/__fixtures__');

interface Candidate {
	loopId: string;
	runId: string;
	waxRunId: string | null;
	carts: number;
	createdAt: Date;
	commands: number;
}

async function candidates(db: Db): Promise<Candidate[]> {
	const loops = await db
		.collection('arm_wax_fill_runs')
		.find({ status: 'completed', opentronsRunId: { $type: 'string' } }, { projection: { opentronsRunId: 1, waxRunId: 1, cycles: 1, requestedRuns: 1, createdAt: 1, dryFill: 1 } })
		.sort({ createdAt: -1 })
		.toArray();
	const out: Candidate[] = [];
	for (const l of loops as any[]) {
		if (l.dryFill) continue;
		const wax = (await db
			.collection('wax_filling_runs')
			.findOne({ opentronsRunId: l.opentronsRunId }, { projection: { opentronsRunFinalStatus: 1, armWaxFill: 1, protocolParameters: 1, 'startIntent.createArgs.runTimeParameterValues': 1 } })) as any;
		if (!wax || wax.opentronsRunFinalStatus !== 'succeeded') continue;
		if (wax.armWaxFill?.rehearsal || wax.armWaxFill?.dryFill) continue;
		const rtp = rtpOf(wax);
		if (!rtp || rtp.wax === false) continue;
		const commands = await db.collection('robot_arm_moves').countDocuments({ device: 'ot2', runId: l.opentronsRunId });
		if (!commands) continue;
		out.push({ loopId: String(l._id), runId: l.opentronsRunId, waxRunId: wax._id ?? null, carts: Number(rtp.cartridges ?? l.requestedRuns ?? 1), createdAt: l.createdAt, commands });
	}
	return out;
}

function rtpOf(wax: any): Record<string, unknown> | null {
	return wax?.startIntent?.createArgs?.runTimeParameterValues ?? wax?.protocolParameters ?? null;
}

function pick(list: Candidate[]): Candidate | null {
	return list.find((c) => c.carts >= 2) ?? list[0] ?? null;
}

const num = (s: string) => Number(s);

async function exportRun(db: Db, runId: string) {
	const loop = (await db.collection('arm_wax_fill_runs').findOne({ opentronsRunId: runId })) as any;
	const wax = (await db.collection('wax_filling_runs').findOne({ opentronsRunId: runId })) as any;
	if (!wax) throw new Error(`No wax_filling_runs row has opentronsRunId ${runId}`);
	const rows = (await db
		.collection('robot_arm_moves')
		.find({ device: 'ot2', runId, seq: { $type: 'number' } }, { projection: { seq: 1, kind: 1, params: 1, durationMs: 1, ok: 1, at: 1 } })
		.sort({ seq: 1 })
		.toArray()) as any[];
	const commands = rows.map((r) => ({ seq: r.seq, commandType: r.kind, params: r.params ?? {}, ok: r.ok ?? null, durationMs: r.durationMs ?? null }));

	// Decisions, barcodes and probe outcome from the run's own comments.
	const decisions: Record<string, 'fill' | 'skip'> = {};
	const barcodes: Record<string, string | null> = {};
	let baseline: { x: number; y: number } | null = null;
	const adjusts: { x: number; y: number; message: string }[] = [];
	for (const c of commands) {
		if (c.commandType !== 'comment') continue;
		const msg = String(c.params?.message ?? '');
		let m = /^ARM CART (\d+) FILLED\s*(.*)$/.exec(msg);
		if (m) {
			decisions[m[1]] = 'fill';
			barcodes[m[1]] = m[2] && m[2] !== 'None' ? m[2] : null;
			continue;
		}
		m = /^ARM CART (\d+) SKIPPED/.exec(msg);
		if (m) {
			decisions[m[1]] = 'skip';
			continue;
		}
		m = /^Offset calibration: x=(-?[\d.]+), y=(-?[\d.]+)/.exec(msg);
		if (m) baseline = { x: num(m[1]), y: num(m[2]) };
		m = /^Tip calibration OK.*adjust x=(-?[\d.]+), y=(-?[\d.]+)/.exec(msg);
		if (m) adjusts.push({ x: num(m[1]), y: num(m[2]), message: msg });
	}

	// The labware the run loaded, from the shared definitions.
	const labware: unknown[] = [];
	for (const c of commands.filter((c) => c.commandType === 'loadLabware')) {
		const p = c.params as any;
		const def = (await db.collection('labware_definitions').findOne({ loadName: p.loadName, namespace: p.namespace, version: p.version })) as any;
		labware.push({
			slot: String(p.location?.slotName ?? ''),
			loadName: p.loadName,
			namespace: p.namespace,
			version: p.version,
			definitionUpdatedAt: def?.updatedAt ?? null,
			changedSinceRun: !!(def?.updatedAt && wax.runStartTime && new Date(def.updatedAt) > new Date(wax.runStartTime)),
			definition: def?.definition ?? null
		});
	}

	// Some runs miss the comment (see duplicatedPauses below): the loop's own cycles say what BIMS decided.
	let decisionsSource = 'comments';
	for (const c of (loop?.cycles ?? []) as any[]) {
		const k = String(c.index);
		if (decisions[k]) continue;
		if (c.fillSeq != null) decisions[k] = 'fill';
		else if (c.skipSeq != null) decisions[k] = 'skip';
		else continue;
		barcodes[k] = barcodes[k] ?? c.barcode ?? null;
		decisionsSource = 'comments + arm_wax_fill_runs.cycles';
	}
	// A Movement Log quirk: the first command after a resume can be logged as a second copy of the pause.
	const duplicatedPauses = commands
		.filter((c, i) => i > 0 && c.commandType === 'waitForResume' && commands[i - 1].commandType === 'waitForResume' && commands[i - 1].params?.message === c.params?.message)
		.map((c) => c.seq);

	const rtp = rtpOf(wax);
	const fixture = {
		runId,
		exportedAt: new Date().toISOString(),
		note: 'Exported read-only by scripts/step-program/export-golden.ts (STEP-PROGRAM-1 §6.7).',
		robot: wax.robot ?? null,
		loop: loop
			? {
					_id: loop._id,
					requestedRuns: loop.requestedRuns,
					completedRuns: loop.completedRuns,
					skippedRuns: loop.skippedRuns ?? 0,
					startStep: loop.startStep ?? null,
					grabAnimation: loop.grabAnimation ?? null,
					withdrawAnimation: loop.withdrawAnimation ?? null,
					failAnimation: loop.failAnimation ?? null,
					cycles: (loop.cycles ?? []).map((c: any) => ({ index: c.index, barcode: c.barcode ?? null, chainedGrab: !!c.chainedGrab, skipSeq: c.skipSeq ?? null, fillSeq: c.fillSeq ?? null }))
				}
			: null,
		waxRun: {
			_id: wax._id,
			status: wax.status,
			opentronsRunFinalStatus: wax.opentronsRunFinalStatus ?? null,
			runStartTime: wax.runStartTime ?? null,
			armWaxFill: wax.armWaxFill ?? null,
			pipetteTipState: wax.pipetteTipState ?? null
		},
		runTimeParametersSource: wax?.startIntent?.createArgs?.runTimeParameterValues ? 'startIntent.createArgs.runTimeParameterValues' : 'protocolParameters',
		runTimeParameters: rtp,
		decisions,
		decisionsSource,
		barcodes,
		duplicatedPauses,
		probe: { baseline, adjusts },
		labware,
		commands
	};
	mkdirSync(OUT_DIR, { recursive: true });
	const file = resolve(OUT_DIR, `golden-${runId}.json`);
	writeFileSync(file, JSON.stringify(fixture, null, '\t') + '\n');
	console.log(`wrote ${file}: ${commands.length} commands, decisions ${JSON.stringify(decisions)}, adjusts ${JSON.stringify(adjusts.map((a) => [a.x, a.y]))}`);
}

async function main() {
	const uri = process.env.MONGODB_URI;
	if (!uri) throw new Error('MONGODB_URI not set in .env');
	const client = new MongoClient(uri, { readPreference: 'secondaryPreferred' });
	await client.connect();
	try {
		const db = client.db();
		const arg = process.argv.slice(2).find((a) => !a.startsWith('--'));
		if (process.argv.includes('--list')) {
			for (const c of await candidates(db)) console.log(c.runId, c.loopId, `${c.carts} cart(s)`, `${c.commands} commands`, c.createdAt.toISOString());
			return;
		}
		let runId = arg;
		if (!runId) {
			const c = pick(await candidates(db));
			if (!c) throw new Error('No succeeded wax loop with recorded OT-2 commands found.');
			console.log(`picked ${c.runId} (loop ${c.loopId}, ${c.carts} cart(s))`);
			runId = c.runId;
		}
		await exportRun(db, runId);
	} finally {
		await client.close();
	}
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});

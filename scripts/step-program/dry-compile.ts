/**
 * STEP-PROGRAM-1 — compile and check a Step Program against the real BIMS
 * data, without saving anything.
 *
 *   npx tsx --tsconfig scripts/tsconfig.json scripts/step-program/dry-compile.ts [--carts=3] [--json]
 *
 * READ-ONLY. It resolves the CompileInputs for the arm-line robot
 * (ArmWaxFillSettings.robotId) through the very function compileStepProgram
 * uses (compileWithoutSaving → resolveCompileInputs), compiles with the default
 * options (fluid dry, 3 carts, lift mode home, chainGrab from settings,
 * lookahead 1), runs checkProgram and prints what came out.
 *
 * Guard: before any server module loads, every write method of the MongoDB
 * driver's Collection (insert / update / replace / delete / findOneAndX /
 * bulkWrite / index and collection creation / drop / rename) is replaced by
 * one that throws, and so is fetch: only find / findOne / lean / aggregate /
 * count reads can reach the database, and nothing reaches a robot or a Pi.
 */
import 'dotenv/config';
import mongoose from 'mongoose';

// ── Write guard (installed before any model or service is imported) ─────────
const BLOCKED_WRITES = [
	'insertOne',
	'insertMany',
	'updateOne',
	'updateMany',
	'replaceOne',
	'deleteOne',
	'deleteMany',
	'findOneAndUpdate',
	'findOneAndReplace',
	'findOneAndDelete',
	'bulkWrite',
	'createIndex',
	'createIndexes',
	'dropIndex',
	'dropIndexes',
	'drop',
	'rename',
	'initializeOrderedBulkOp',
	'initializeUnorderedBulkOp'
] as const;
const blocked: string[] = [];
const driverCollection = mongoose.mongo.Collection.prototype as unknown as Record<string, unknown>;
for (const m of BLOCKED_WRITES) {
	if (typeof driverCollection[m] !== 'function') continue;
	driverCollection[m] = function (this: { collectionName?: string }) {
		const what = `${this?.collectionName ?? '?'}.${m}`;
		blocked.push(what);
		throw new Error(`dry-compile is read-only: blocked ${what}`);
	};
}
const driverDb = mongoose.mongo.Db.prototype as unknown as Record<string, unknown>;
for (const m of ['createCollection', 'dropCollection', 'dropDatabase', 'renameCollection']) {
	if (typeof driverDb[m] !== 'function') continue;
	driverDb[m] = function () {
		blocked.push(`db.${m}`);
		throw new Error(`dry-compile is read-only: blocked db.${m}`);
	};
}
globalThis.fetch = (async (input: unknown) => {
	blocked.push(`fetch ${String((input as { url?: string })?.url ?? input)}`);
	throw new Error('dry-compile makes no network calls');
}) as typeof fetch;

const args = process.argv.slice(2);
const argOf = (k: string) => args.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const asJson = args.includes('--json');

async function main() {
	if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI not set in .env');
	// Imported only now, after the guard is in place.
	const { connectDB } = await import('../../src/lib/server/db/connection.js');
	const { getSettings } = await import('../../src/lib/server/arm-wax-fill.js');
	const { getRobot } = await import('../../src/lib/server/opentrons/proxy.js');
	const { cleanCompileOptions } = await import('../../src/lib/server/step-program/service.js');
	const { compileWithoutSaving } = await import('../../src/lib/server/step-program/preview.js');

	await connectDB();
	const settings = await getSettings();
	if (!settings.robotId) throw new Error('ArmWaxFillSettings has no arm-line robot');
	const robot = (await getRobot(settings.robotId)) as { _id: string; name?: string; bridgeDeviceId?: string } | null;
	if (!robot) throw new Error(`Arm-line robot ${settings.robotId} not found or inactive`);

	const options = cleanCompileOptions({
		fluid: 'dry',
		carts: Number(argOf('carts') ?? 3),
		liftMode: 'home',
		chainGrab: settings.chainGrab,
		lookahead: 1
	});
	const r = await compileWithoutSaving(robot, 'Dry Compile (Not Saved)', options, 'dry-compile');
	const { inputs, program, check } = r;

	const count = (steps: { type: string }[]) => {
		const by: Record<string, number> = {};
		for (const s of steps) by[s.type] = (by[s.type] ?? 0) + 1;
		return by;
	};
	const anims = (['grab', 'withdraw', 'fail'] as const).map((k) => {
		const a = inputs.arm[k];
		return a ? `${k}: ${a.kind} "${a.name}" (${a.id}) ${a.keyframes.length} keyframes @ ${a.rateHz ?? '-'} Hz` : `${k}: none`;
	});
	const out = {
		robot: inputs.robot,
		options,
		inputs: {
			cart: inputs.cart,
			scan: inputs.scan,
			dispenseDepth: inputs.dispenseDepth,
			channels: inputs.channels,
			gateVolumes: inputs.gateVolumes,
			calibrator: inputs.calibrator,
			useTipCalibration: inputs.useTipCalibration,
			aspirateRemainder: inputs.aspirateRemainder,
			tiprack: { loadName: inputs.tiprack.loadName, offset: inputs.tiprack.offset },
			tuberack: { loadName: inputs.tuberack.loadName, offset: inputs.tuberack.offset },
			tip: inputs.tip,
			arm: anims,
			armRateHz: inputs.arm.rateHz
		},
		sources: inputs.sources,
		stamp: r.stamp,
		programBytes: r.programJson.length,
		check: { ok: check.ok, checkerVersion: check.checkerVersion, errors: check.errors, warnings: check.warnings, summary: check.summary },
		steps: {
			ot2: program.tracks.ot2.length,
			arm: program.tracks.arm.length,
			safeStop: program.safeStop.length,
			ot2ByType: count(program.tracks.ot2),
			armByType: count(program.tracks.arm)
		},
		blockedWrites: blocked
	};
	if (asJson) {
		console.log(JSON.stringify(out, null, 2));
		return;
	}
	const line = (k: string, v: unknown) => console.log(`  ${k.padEnd(20)} ${typeof v === 'string' ? v : JSON.stringify(v)}`);
	console.log(`Robot: ${inputs.robot.name} (${inputs.robot.id}, slot ${inputs.robot.slot})`);
	console.log(`Options: ${JSON.stringify(options)}`);
	console.log('Inputs:');
	for (const [k, v] of Object.entries(out.inputs)) {
		if (k === 'arm') for (const a of v as string[]) line('arm', a);
		else line(k, v);
	}
	console.log('Sources:');
	for (const [k, v] of Object.entries(inputs.sources)) line(k, v);
	console.log(`Check: ${check.ok ? 'OK' : 'FAILED'} (${check.checkerVersion}) — ${check.errors.length} errors, ${check.warnings.length} warnings`);
	for (const e of check.errors) console.log(`  ERROR ${e.rule}${e.stepId ? ` @ ${e.stepId}` : ''}: ${e.message}`);
	for (const w of check.warnings) console.log(`  WARN  ${w.rule}${w.stepId ? ` @ ${w.stepId}` : ''}: ${w.message}`);
	const s = check.summary;
	console.log(
		`Summary: tips worst case ${s.tipsWorstCase}, wax needed ${s.waxNeededUl} µL, planned ${s.plannedSeconds.ot2} s OT-2 / ${s.plannedSeconds.arm} s arm, steps ${s.steps.ot2} OT-2 / ${s.steps.arm} arm`
	);
	console.log(`Steps: OT-2 ${out.steps.ot2}, arm ${out.steps.arm}, safe stop ${out.steps.safeStop}`);
	line('ot2 by type', out.steps.ot2ByType);
	line('arm by type', out.steps.armByType);
	console.log(`Stamp: ${r.stamp} (${r.programJson.length} bytes)`);
	console.log(`Blocked writes / network calls: ${blocked.length ? blocked.join(', ') : 'none'}`);
}

main()
	.catch((e) => {
		console.error(`dry-compile failed: ${e instanceof Error ? `${e.name === 'StepProgramError' ? '' : `${e.name}: `}${e.message}` : String(e)}`);
		if (blocked.length) console.error(`Blocked: ${blocked.join(', ')}`);
		process.exitCode = 1;
	})
	.finally(() => mongoose.disconnect().catch(() => {}));

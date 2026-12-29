#!/usr/bin/env node
// Ratchet for the automated check (PRD 10, R17).
//
// `npm run check` and the unit tests already had failures on `master` when the check was introduced.
// A check that is red from day one protects nothing, so this script compares the current result with
// a checked-in list of known failures (scripts/check-baseline.json) and fails only when something is
// NEW. Fixing a known failure never fails the check; it prints a reminder to shrink the list.
//
//   node scripts/check-baseline.mjs types            # svelte-check, compared with typeErrors
//   node scripts/check-baseline.mjs unit             # vitest unit tests, compared with knownFailingTests
//   node scripts/check-baseline.mjs types --update   # rewrite that part of the baseline from this run
//   node scripts/check-baseline.mjs unit  --update
//   ... --baseline <file>                            # another baseline file (default: next to this script)
//
// Run `npx svelte-kit sync` first (the `check:ci` npm script does).
//
// Type errors are counted per "file::code" (TypeScript or Svelte diagnostic code). Line numbers and
// message text are left out on purpose: lines move with every edit, and some messages print the
// machine's environment variable names, which differ between a laptop and the CI runner.
// Known limit: a new error with the same code in the same file, landed in the same change that fixes
// an old one, is not noticed.

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_BASELINE = join(HERE, 'check-baseline.json');

// ---------------------------------------------------------------- pure parts (tested)

/** Parse `svelte-check --output machine-verbose`. */
export function parseSvelteCheck(output) {
	const errors = [];
	let completed = false;
	for (const line of String(output).split('\n')) {
		const m = /^\d+ (.*)$/.exec(line.trim());
		if (!m) continue;
		const rest = m[1];
		if (rest.startsWith('COMPLETED ')) {
			completed = true;
			continue;
		}
		if (!rest.startsWith('{')) continue;
		let d;
		try {
			d = JSON.parse(rest);
		} catch {
			continue;
		}
		if (d.type !== 'ERROR') continue;
		errors.push({
			file: String(d.filename ?? '').split('\\').join('/'),
			code: String(d.code ?? 'unknown'),
			line: (d.start?.line ?? 0) + 1,
			message: String(d.message ?? '')
		});
	}
	return { errors, completed };
}

export function typeErrorKey(e) {
	return `${e.file}::${e.code}`;
}

/** Group errors into the baseline shape: { "file::code": { count, example } }. */
export function summariseTypeErrors(errors) {
	const out = {};
	for (const e of errors) {
		const key = typeErrorKey(e);
		const first = e.message.split('\n')[0];
		out[key] ??= { count: 0, example: first.length <= 160 ? first : '(long message omitted)' };
		out[key].count += 1;
	}
	return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

/**
 * Compare this run's errors with the baseline.
 * `fresh` = errors that push a key above its baseline count (all errors of that key are listed, since
 * nothing says which one is the new one). `fixed` = keys now below their baseline count.
 */
export function compareTypeErrors(errors, baselineTypeErrors = {}) {
	const byKey = new Map();
	for (const e of errors) {
		const key = typeErrorKey(e);
		if (!byKey.has(key)) byKey.set(key, []);
		byKey.get(key).push(e);
	}
	const fresh = [];
	for (const [key, list] of byKey) {
		const allowed = baselineTypeErrors[key]?.count ?? 0;
		if (list.length > allowed) fresh.push({ key, allowed, found: list.length, errors: list });
	}
	const fixed = [];
	for (const [key, entry] of Object.entries(baselineTypeErrors)) {
		const found = byKey.get(key)?.length ?? 0;
		if (found < entry.count) fixed.push({ key, allowed: entry.count, found });
	}
	return { fresh, fixed };
}

/** Failed test names from a vitest `--reporter=json` report: "path/to/file.test.ts > suite > test". */
export function failedTestsFromVitestJson(report, root) {
	const failed = [];
	for (const file of report?.testResults ?? []) {
		const rel = relative(root, file.name ?? '').split(sep).join('/');
		const bad = (file.assertionResults ?? []).filter((a) => a.status === 'failed');
		for (const a of bad) {
			const name = a.fullName || [...(a.ancestorTitles ?? []), a.title].join(' ');
			failed.push(`${rel} > ${String(name).trim()}`);
		}
		if (bad.length === 0 && file.status === 'failed') failed.push(`${rel} > (file failed to load)`);
	}
	return [...new Set(failed)].sort();
}

export function compareFailedTests(failed, known = []) {
	const knownSet = new Set(known);
	const failedSet = new Set(failed);
	return {
		fresh: failed.filter((f) => !knownSet.has(f)),
		fixed: known.filter((k) => !failedSet.has(k))
	};
}

// ---------------------------------------------------------------- command line

function readBaseline(file) {
	if (!existsSync(file)) return { typeErrors: {}, knownFailingTests: [] };
	const b = JSON.parse(readFileSync(file, 'utf8'));
	return { ...b, typeErrors: b.typeErrors ?? {}, knownFailingTests: b.knownFailingTests ?? [] };
}

function writeBaseline(file, baseline) {
	writeFileSync(file, JSON.stringify(baseline, null, '\t') + '\n');
}

function runTypes(root, baselineFile, update) {
	const bin = join(root, 'node_modules', 'svelte-check', 'bin', 'svelte-check');
	const r = spawnSync(process.execPath, [bin, '--tsconfig', './tsconfig.json', '--output', 'machine-verbose'], {
		cwd: root,
		encoding: 'utf8',
		maxBuffer: 256 * 1024 * 1024
	});
	const { errors, completed } = parseSvelteCheck(r.stdout ?? '');
	if (!completed) {
		console.error('check-baseline: svelte-check did not finish (no COMPLETED line). Its output:');
		console.error((r.stdout ?? '').slice(-4000));
		console.error((r.stderr ?? '').slice(-4000));
		return 2;
	}
	const baseline = readBaseline(baselineFile);
	if (update) {
		baseline.typeErrors = summariseTypeErrors(errors);
		writeBaseline(baselineFile, baseline);
		console.log(`check-baseline: wrote ${errors.length} known type error(s) to ${baselineFile}`);
		return 0;
	}
	const { fresh, fixed } = compareTypeErrors(errors, baseline.typeErrors);
	const known = Object.values(baseline.typeErrors).reduce((n, e) => n + e.count, 0);
	console.log(`check-baseline: svelte-check found ${errors.length} error(s); the baseline allows ${known}.`);
	for (const f of fixed) {
		console.log(`  fixed: ${f.key} (baseline ${f.allowed}, now ${f.found}) — run "node scripts/check-baseline.mjs types --update" and commit the smaller baseline.`);
	}
	if (fresh.length === 0) {
		console.log('check-baseline: no new type errors.');
		return 0;
	}
	console.error('check-baseline: NEW type errors (not in scripts/check-baseline.json):');
	for (const f of fresh) {
		console.error(`\n  ${f.key} — baseline allows ${f.allowed}, found ${f.found}:`);
		for (const e of f.errors) console.error(`    ${e.file}:${e.line}  ${e.message.split('\n')[0].slice(0, 300)}`);
	}
	console.error('\nFix them. Do not add them to the baseline to make the check pass.');
	return 1;
}

function runUnit(root, baselineFile, update) {
	const dir = mkdtempSync(join(tmpdir(), 'check-baseline-'));
	const out = join(dir, 'vitest.json');
	try {
		const bin = join(root, 'node_modules', 'vitest', 'vitest.mjs');
		const r = spawnSync(
			process.execPath,
			[bin, 'run', '--config', 'tests/vitest.unit.config.ts', '--reporter=default', '--reporter=json', `--outputFile.json=${out}`],
			{ cwd: root, stdio: 'inherit' }
		);
		if (!existsSync(out)) {
			console.error(`check-baseline: vitest wrote no report (exit ${r.status}).`);
			return 2;
		}
		const report = JSON.parse(readFileSync(out, 'utf8'));
		const failed = failedTestsFromVitestJson(report, root);
		const baseline = readBaseline(baselineFile);
		if (update) {
			baseline.knownFailingTests = failed;
			writeBaseline(baselineFile, baseline);
			console.log(`check-baseline: wrote ${failed.length} known failing test(s) to ${baselineFile}`);
			return 0;
		}
		const { fresh, fixed } = compareFailedTests(failed, baseline.knownFailingTests);
		console.log(`check-baseline: ${report.numTotalTests ?? '?'} unit tests, ${failed.length} failed; the baseline allows ${baseline.knownFailingTests.length}.`);
		for (const k of fixed) console.log(`  fixed: ${k} — remove it from knownFailingTests in scripts/check-baseline.json.`);
		if ((report.numTotalTests ?? 0) === 0) {
			console.error('check-baseline: vitest ran no tests.');
			return 2;
		}
		if (fresh.length === 0) {
			console.log('check-baseline: no new failing unit tests.');
			return 0;
		}
		console.error('check-baseline: NEW failing unit tests:');
		for (const f of fresh) console.error(`  ${f}`);
		return 1;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function main(argv) {
	const args = argv.slice(2);
	const mode = args.find((a) => a === 'types' || a === 'unit');
	const update = args.includes('--update');
	const bi = args.indexOf('--baseline');
	const baselineFile = bi >= 0 && args[bi + 1] ? resolve(args[bi + 1]) : DEFAULT_BASELINE;
	if (!mode) {
		console.error('usage: node scripts/check-baseline.mjs <types|unit> [--update] [--baseline <file>]');
		return 2;
	}
	const root = process.cwd();
	return mode === 'types' ? runTypes(root, baselineFile, update) : runUnit(root, baselineFile, update);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	process.exit(main(process.argv));
}

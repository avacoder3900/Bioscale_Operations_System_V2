// node --test scripts/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
	parseSvelteCheck, summariseTypeErrors, compareTypeErrors,
	failedTestsFromVitestJson, compareFailedTests, DEFAULT_BASELINE
} from './check-baseline.mjs';

const line = (o) => `1798567811526 ${JSON.stringify(o)}`;
const err = (filename, code, l = 1, message = 'boom') => line({ type: 'ERROR', filename, start: { line: l, character: 0 }, message, code });
const OUT = [
	'1798567811000 START "/repo"',
	err('src/a.ts', 2769, 160, 'No overload matches this call.\n  detail'),
	err('src/b.svelte', 7006, 10),
	err('src/b.svelte', 7006, 20),
	line({ type: 'WARNING', filename: 'src/c.svelte', start: { line: 1, character: 0 }, message: 'w', code: 'x' }),
	'1798567811534 COMPLETED 10 FILES 3 ERRORS 1 WARNINGS 2 FILES_WITH_PROBLEMS'
].join('\n');

test('parses machine-verbose output: errors only, 1-based lines, completion flag', () => {
	const { errors, completed } = parseSvelteCheck(OUT);
	assert.equal(completed, true);
	assert.equal(errors.length, 3);
	assert.deepEqual(errors[0], { file: 'src/a.ts', code: '2769', line: 161, message: 'No overload matches this call.\n  detail' });
	assert.equal(parseSvelteCheck('garbage\n').completed, false);
});

test('baseline shape: counted per file and code, first line as example', () => {
	const s = summariseTypeErrors(parseSvelteCheck(OUT).errors);
	assert.deepEqual(s, {
		'src/a.ts::2769': { count: 1, example: 'No overload matches this call.' },
		'src/b.svelte::7006': { count: 2, example: 'boom' }
	});
});

test('known errors pass, moved lines pass, new errors fail, fixed errors are reported', () => {
	const baseline = summariseTypeErrors(parseSvelteCheck(OUT).errors);
	const same = parseSvelteCheck(OUT.replace('"line":10', '"line":99')).errors;
	assert.deepEqual(compareTypeErrors(same, baseline), { fresh: [], fixed: [] });

	const more = parseSvelteCheck(OUT + '\n' + err('src/b.svelte', 7006, 30)).errors;
	const r1 = compareTypeErrors(more, baseline);
	assert.equal(r1.fresh.length, 1);
	assert.equal(r1.fresh[0].key, 'src/b.svelte::7006');
	assert.equal(r1.fresh[0].found, 3);

	const newFile = parseSvelteCheck(OUT + '\n' + err('src/new.ts', 2322)).errors;
	assert.equal(compareTypeErrors(newFile, baseline).fresh[0].key, 'src/new.ts::2322');

	const newCode = parseSvelteCheck(OUT + '\n' + err('src/a.ts', 2322)).errors;
	assert.equal(compareTypeErrors(newCode, baseline).fresh[0].key, 'src/a.ts::2322');

	const fewer = parseSvelteCheck(OUT).errors.slice(0, 2);
	assert.deepEqual(compareTypeErrors(fewer, baseline), { fresh: [], fixed: [{ key: 'src/b.svelte::7006', allowed: 2, found: 1 }] });
	assert.equal(compareTypeErrors(more, {}).fresh.length, 2);
});

test('unit tests: failed names from a vitest json report, compared with the known list', () => {
	const report = {
		testResults: [
			{ name: '/repo/src/x.test.ts', status: 'failed', assertionResults: [
				{ fullName: 'x does y', status: 'failed' }, { fullName: 'x does z', status: 'passed' }] },
			{ name: '/repo/src/broken.test.ts', status: 'failed', assertionResults: [] },
			{ name: '/repo/src/ok.test.ts', status: 'passed', assertionResults: [{ fullName: 'ok', status: 'passed' }] }
		]
	};
	const failed = failedTestsFromVitestJson(report, '/repo');
	assert.deepEqual(failed, ['src/broken.test.ts > (file failed to load)', 'src/x.test.ts > x does y']);
	assert.deepEqual(compareFailedTests(failed, ['src/x.test.ts > x does y', 'src/gone.test.ts > old']), {
		fresh: ['src/broken.test.ts > (file failed to load)'],
		fixed: ['src/gone.test.ts > old']
	});
});

test('the checked-in baseline is well formed', () => {
	const b = JSON.parse(readFileSync(DEFAULT_BASELINE, 'utf8'));
	for (const [key, v] of Object.entries(b.typeErrors)) {
		assert.match(key, /^.+::\w+$/);
		assert.ok(Number.isInteger(v.count) && v.count > 0, key);
	}
	assert.ok(Array.isArray(b.knownFailingTests));
});

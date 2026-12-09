import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { controlRefusal, isKnownAction } from '../lib/refusal.mjs';

// The same cases BIMS runs against its own controlRefusal (service.test.ts).
const CASES = JSON.parse(readFileSync(new URL('./refusal-cases.json', import.meta.url), 'utf8'));

test('controlRefusal matches the shared BIMS cases', () => {
	assert.ok(CASES.length > 10);
	for (const c of CASES) {
		assert.equal(controlRefusal(c.status, c.action, c.controls), c.expect, `${c.status} ${c.action} ${JSON.stringify(c.controls)}`);
	}
});

test('known actions', () => {
	for (const a of ['pause', 'resume', 'stop', 'abort', 'retryTip:A1', 'retryTip:H12']) assert.ok(isKnownAction(a), a);
	for (const a of ['retryTip:I1', 'retryTip:A13', 'retryTip:A0', 'go', '', null]) assert.ok(!isKnownAction(a), String(a));
});

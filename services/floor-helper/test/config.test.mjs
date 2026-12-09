import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeConfig, DEFAULT_ORIGINS } from '../lib/config.mjs';

test('config defaults', () => {
	const c = normalizeConfig({ key: 'k'.repeat(32) });
	assert.equal(c.port, 8790);
	assert.equal(c.lanHost, '10.77.0.81');
	assert.deepEqual(c.allowedOrigins, DEFAULT_ORIGINS);
});

test('config refuses a missing or short key', () => {
	assert.throws(() => normalizeConfig({}));
	assert.throws(() => normalizeConfig({ key: 'short' }));
});

test('config keeps only origin-shaped allowedOrigins', () => {
	const c = normalizeConfig({ key: 'k'.repeat(32), allowedOrigins: ['http://localhost:5176', 'http://x/y', 7], port: 9000, lanHost: '10.0.0.2' });
	assert.deepEqual(c.allowedOrigins, ['http://localhost:5176']);
	assert.equal(c.port, 9000);
	assert.equal(c.lanHost, '10.0.0.2');
});

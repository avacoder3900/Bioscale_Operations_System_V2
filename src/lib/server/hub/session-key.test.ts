/** Hub PRD 30 R21: the per-session key. Derived, never stored; the runner key itself is not a session key. */
import { describe, expect, it, vi } from 'vitest';

vi.mock('$env/dynamic/private', () => ({ env: {} }));

import { checkSessionAuth, sessionKeyFor } from './session-key';

// Placeholders, not keys.
const RUNNER = 'unit-runner-placeholder-' + 'r7'.repeat(12);
const head = (h: Record<string, string>) => new Headers(h);
const as = (sessionId: string, key = sessionKeyFor(RUNNER, sessionId)) => head({ authorization: `Bearer ${key}`, 'x-hub-session-id': sessionId });

describe('session key', () => {
	it('is the same for the same session and different for another session or another runner key', () => {
		expect(sessionKeyFor(RUNNER, 'sessA')).toBe(sessionKeyFor(RUNNER, 'sessA'));
		expect(sessionKeyFor(RUNNER, 'sessA')).toMatch(/^[0-9a-f]{64}$/);
		expect(sessionKeyFor(RUNNER, 'sessA')).not.toBe(sessionKeyFor(RUNNER, 'sessB'));
		expect(sessionKeyFor(RUNNER + 'x', 'sessA')).not.toBe(sessionKeyFor(RUNNER, 'sessA'));
		expect(sessionKeyFor(RUNNER, 'sessA')).not.toContain(RUNNER);
	});
	it('lets in the session whose key it is', () => {
		expect(checkSessionAuth(as('sessA'), RUNNER)).toEqual({ ok: true, sessionId: 'sessA' });
	});
	it("refuses another session's key, the runner key itself, a malformed id and no key", () => {
		expect(checkSessionAuth(as('sessA', sessionKeyFor(RUNNER, 'sessB')), RUNNER)).toMatchObject({ ok: false, status: 401, presented: true });
		expect(checkSessionAuth(as('sessA', RUNNER), RUNNER)).toMatchObject({ ok: false, status: 401, presented: true });
		expect(checkSessionAuth(as('../sessA'), RUNNER)).toMatchObject({ ok: false, status: 401 });
		expect(checkSessionAuth(head({ authorization: `Bearer ${sessionKeyFor(RUNNER, 'sessA')}` }), RUNNER)).toMatchObject({ ok: false, status: 401 });
		expect(checkSessionAuth(head({ 'x-hub-session-id': 'sessA' }), RUNNER)).toMatchObject({ ok: false, status: 401, presented: false });
		expect(checkSessionAuth(head({ cookie: 'auth-session=abc' }), RUNNER)).toMatchObject({ ok: false, presented: false });
	});
	it('is closed, not open, when no runner key is configured', () => {
		expect(checkSessionAuth(as('sessA'), undefined)).toMatchObject({ ok: false, status: 503 });
		expect(checkSessionAuth(as('sessA', sessionKeyFor('', 'sessA')), '')).toMatchObject({ ok: false, status: 503 });
	});
});

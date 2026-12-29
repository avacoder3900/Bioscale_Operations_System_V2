/**
 * Hub PRD 12 A13 / D16: roster and away edits need `cleaning:admin`;
 * reading needs `kanban:read`; generating needs `kanban:write`.
 */
import { describe, it, expect, vi } from 'vitest';

const { saveRoster, addAway } = vi.hoisted(() => ({ saveRoster: vi.fn(async () => ({ id: 'r1' })), addAway: vi.fn(async () => ({ id: 'r1' })) }));
vi.mock('$lib/server/db', () => ({}));
// The real module (so the real permission constant is under test), with the two writers stubbed.
vi.mock('$lib/server/routine/roster', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), saveRoster, addAway }));

import { PUT } from '../../../routes/api/routine/roster/+server';
import { POST as AWAY } from '../../../routes/api/routine/roster/away/+server';
import { ROSTER_EDIT_PERMISSION } from './roster';

const user = (...permissions: string[]) => ({ _id: 'u1', username: 'nick', roles: [{ roleName: 'engineer', permissions }] });
const event = (u: unknown, body: unknown) =>
	({ locals: { user: u }, request: new Request('http://x/api/routine/roster', { method: 'PUT', body: JSON.stringify(body) }), url: new URL('http://x/') }) as any;

describe('A13: roster edits need cleaning:admin', () => {
	it('names the permission the PRD names', () => {
		expect(ROSTER_EDIT_PERMISSION).toBe('cleaning:admin');
	});

	it('403 for a list user without cleaning:admin, and nothing is saved', async () => {
		const u = user('bims', 'kanban:read', 'kanban:write', 'cleaning:read', 'cleaning:write');
		await expect(PUT(event(u, { kind: 'cleaning', memberIds: [] }))).rejects.toMatchObject({ status: 403 });
		await expect(AWAY(event(u, { kind: 'cleaning', userId: 'u1', from: '2026-12-29', to: '2026-12-29' }))).rejects.toMatchObject({ status: 403 });
		expect(saveRoster).not.toHaveBeenCalled();
		expect(addAway).not.toHaveBeenCalled();
	});

	it('401 with no session', async () => {
		const res = (await PUT(event(null, {}))) as Response;
		expect(res.status).toBe(401);
	});

	it('saves for cleaning:admin', async () => {
		const res = (await PUT(event(user('bims', 'cleaning:admin'), { kind: 'cleaning', memberIds: ['u1'] }))) as Response;
		expect(res.status).toBe(200);
		expect(saveRoster).toHaveBeenCalledWith('cleaning', ['u1'], { _id: 'u1', username: 'nick' });
	});
});

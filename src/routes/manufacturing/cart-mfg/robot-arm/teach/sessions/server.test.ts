/**
 * Teach › Teleop Sessions endpoint. The DB is mocked; what is pinned here is
 * the permission, the type/status filters (unknown values ignored), newest
 * first and the 50-per-page window.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { error } from '@sveltejs/kit';

const { requirePermission, chain, model } = vi.hoisted(() => {
	const chain = {
		select: vi.fn(),
		sort: vi.fn(),
		skip: vi.fn(),
		limit: vi.fn(),
		lean: vi.fn()
	};
	return {
		requirePermission: vi.fn(),
		chain,
		model: { find: vi.fn(), countDocuments: vi.fn() }
	};
});
vi.mock('$lib/server/permissions', () => ({ requirePermission }));
vi.mock('$lib/server/db/connection', () => ({ connectDB: vi.fn() }));
vi.mock('$lib/server/db/models', () => ({ RobotArmRun: model }));

import { GET } from './+server';

const user = { _id: 'u1', username: 'alejandro' };
const row = { _id: 'r1', runId: 'run-1', type: 'teleop', status: 'completed', startedAt: new Date('2026-08-05T10:00:00Z'), endedAt: null };

function get(qs = '', locals: Record<string, unknown> = { user }) {
	return GET({ locals, url: new URL(`http://bims/x${qs}`) } as any);
}

beforeEach(() => {
	vi.clearAllMocks();
	for (const k of ['select', 'sort', 'skip', 'limit'] as const) chain[k].mockReturnValue(chain);
	chain.lean.mockResolvedValue([row]);
	model.find.mockReturnValue(chain);
	model.countDocuments.mockResolvedValue(54);
});

describe('GET teach/sessions', () => {
	it('needs manufacturing:read and refuses without it', async () => {
		requirePermission.mockImplementationOnce(() => {
			throw error(403, 'Permission denied: requires manufacturing:read');
		});
		await expect(get('', {})).rejects.toMatchObject({ status: 403 });
		expect(requirePermission).toHaveBeenCalledWith(undefined, 'manufacturing:read');
		expect(model.find).not.toHaveBeenCalled();
	});

	it('returns every row newest first, page 1 of 50, no filters', async () => {
		const res = await get();
		expect(requirePermission).toHaveBeenCalledWith(user, 'manufacturing:read');
		expect(model.find).toHaveBeenCalledWith({});
		expect(model.countDocuments).toHaveBeenCalledWith({});
		expect(chain.sort).toHaveBeenCalledWith({ createdAt: -1 });
		expect(chain.skip).toHaveBeenCalledWith(0);
		expect(chain.limit).toHaveBeenCalledWith(50);
		const body = await res.json();
		expect(body).toMatchObject({ total: 54, page: 1, pageSize: 50, filters: { type: null, status: null } });
		expect(body.runs).toEqual([{ ...row, startedAt: '2026-08-05T10:00:00.000Z' }]);
	});

	it('filters by type and status', async () => {
		const res = await get('?type=teleop&status=failed');
		expect(model.find).toHaveBeenCalledWith({ type: 'teleop', status: 'failed' });
		expect(model.countDocuments).toHaveBeenCalledWith({ type: 'teleop', status: 'failed' });
		expect((await res.json()).filters).toEqual({ type: 'teleop', status: 'failed' });
	});

	it('ignores unknown filter values', async () => {
		const res = await get('?type=%24ne&status=bogus');
		expect(model.find).toHaveBeenCalledWith({});
		expect((await res.json()).filters).toEqual({ type: null, status: null });
	});

	it('pages by 50 and clamps bad page numbers to 1', async () => {
		await get('?page=2');
		expect(chain.skip).toHaveBeenCalledWith(50);
		const body = await (await get('?page=3')).json();
		expect(chain.skip).toHaveBeenLastCalledWith(100);
		expect(body.page).toBe(3);
		await get('?page=-4');
		expect(chain.skip).toHaveBeenLastCalledWith(0);
		const bad = await (await get('?page=abc')).json();
		expect(chain.skip).toHaveBeenLastCalledWith(0);
		expect(bad.page).toBe(1);
	});
});

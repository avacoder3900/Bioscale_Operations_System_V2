/**
 * Work-area permissions (PRD 11 R2–R4). Pure unit tests; the one DB-reading function is
 * tested with `$lib/server/db` mocked. Run: npm run test:unit
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const findById = vi.fn();
vi.mock('$lib/server/db', () => ({
	connectDB: vi.fn(async () => {}),
	KanbanTask: { findById: (id: string) => ({ select: () => ({ lean: () => findById(id) }) }) }
}));

import {
	WORK_AREAS,
	WORK_AREA_PERMISSION,
	WORK_AREA_SUMMARY,
	WORK_AREA_LABEL,
	allowedWorkAreas,
	checkSpawnWorkArea,
	checkWorkAreaAccess,
	effectiveWorkArea,
	suggestWorkArea
} from './work-areas';
import { LEGACY_PERMISSIONS } from '$lib/server/permissions-registry';

const user = (...permissions: string[]) => ({ roles: [{ roleId: 'r', roleName: 'Engineer', permissions }] });
const admin = user('bims', 'admin:full');

describe('work area table', () => {
	it('has the five areas of the contract, each with a label and a summary line', () => {
		expect([...WORK_AREAS]).toEqual(['none', 'bims', 'firmware', 'analysis', 'docs']);
		for (const a of WORK_AREAS) {
			expect(WORK_AREA_LABEL[a]).toBeTruthy();
			expect(WORK_AREA_SUMMARY[a]).toBeTruthy();
		}
	});

	it('asks for an extra permission on firmware and analysis only', () => {
		expect(WORK_AREA_PERMISSION).toEqual({
			none: null,
			bims: null,
			docs: null,
			firmware: 'agent:run:firmware',
			analysis: 'agent:run:analysis'
		});
	});

	it('every area permission is grantable from the roles admin UI', () => {
		for (const p of Object.values(WORK_AREA_PERMISSION)) {
			if (p) expect(LEGACY_PERMISSIONS).toContain(p);
		}
		expect(LEGACY_PERMISSIONS).toContain('agent:run');
	});
});

describe('checkWorkAreaAccess', () => {
	it('refuses everyone without agent:run, in every area', () => {
		for (const a of WORK_AREAS) {
			const r = checkWorkAreaAccess(user('kanban:write', 'agent:run:firmware', 'agent:run:analysis'), a);
			expect(r).toMatchObject({ ok: false, status: 403, code: 'no_permission' });
		}
		expect(checkWorkAreaAccess(null, 'none')).toMatchObject({ ok: false, status: 403 });
	});

	it('lets agent:run alone start none, bims and docs', () => {
		for (const a of ['none', 'bims', 'docs'] as const) {
			expect(checkWorkAreaAccess(user('agent:run'), a)).toEqual({ ok: true, workArea: a });
		}
	});

	it('returns 403 for firmware without agent:run:firmware', () => {
		const r = checkWorkAreaAccess(user('agent:run', 'agent:run:analysis'), 'firmware');
		expect(r).toMatchObject({ ok: false, status: 403, code: 'no_area_permission' });
		expect((r as { error: string }).error).toContain('agent:run:firmware');
	});

	it('returns 403 for analysis without agent:run:analysis', () => {
		const r = checkWorkAreaAccess(user('agent:run', 'agent:run:firmware'), 'analysis');
		expect(r).toMatchObject({ ok: false, status: 403, code: 'no_area_permission' });
		expect((r as { error: string }).error).toContain('agent:run:analysis');
	});

	it('allows the area once the extra permission is held', () => {
		expect(checkWorkAreaAccess(user('agent:run', 'agent:run:firmware'), 'firmware')).toEqual({ ok: true, workArea: 'firmware' });
		expect(checkWorkAreaAccess(user('agent:run', 'agent:run:analysis'), 'analysis')).toEqual({ ok: true, workArea: 'analysis' });
	});

	it('the extra permission without agent:run is not enough', () => {
		expect(checkWorkAreaAccess(user('agent:run:firmware'), 'firmware')).toMatchObject({ ok: false, code: 'no_permission' });
	});

	it('admins pass every area through the admin wildcard', () => {
		for (const a of WORK_AREAS) expect(checkWorkAreaAccess(admin, a).ok).toBe(true);
	});

	it('a research-app role does not count', () => {
		const research = { roles: [{ roleId: 'x', roleName: 'Research Admin', permissions: ['admin:full', 'bims', 'agent:run', 'agent:run:firmware'] }] };
		expect(checkWorkAreaAccess(research, 'firmware')).toMatchObject({ ok: false, status: 403 });
	});

	it('rejects a value that is not an area with 400', () => {
		for (const bad of ['prod', '', null, undefined, 7, 'BIMS']) {
			expect(checkWorkAreaAccess(admin, bad)).toMatchObject({ ok: false, status: 400, code: 'bad_work_area' });
		}
	});
});

describe('allowedWorkAreas', () => {
	it('lists what the picker may offer', () => {
		expect(allowedWorkAreas(user('agent:run'))).toEqual(['none', 'bims', 'docs']);
		expect(allowedWorkAreas(user('agent:run', 'agent:run:analysis'))).toEqual(['none', 'bims', 'analysis', 'docs']);
		expect(allowedWorkAreas(admin)).toEqual([...WORK_AREAS]);
		expect(allowedWorkAreas(user('kanban:write'))).toEqual([]);
	});
});

describe('effectiveWorkArea', () => {
	it('uses the override when sent, else the item, else none', () => {
		expect(effectiveWorkArea('bims', 'docs')).toBe('docs');
		expect(effectiveWorkArea('bims')).toBe('bims');
		expect(effectiveWorkArea('bims', '')).toBe('bims');
		expect(effectiveWorkArea('bims', null)).toBe('bims');
		expect(effectiveWorkArea(undefined)).toBe('none');
		expect(effectiveWorkArea(null, undefined)).toBe('none');
	});

	it('returns null for anything that is not an area', () => {
		expect(effectiveWorkArea('bims', 'production')).toBeNull();
		expect(effectiveWorkArea('everything')).toBeNull();
		expect(effectiveWorkArea('none', { $ne: 'x' })).toBeNull();
	});
});

describe('suggestWorkArea (R3)', () => {
	it('maps tags to an area', () => {
		expect(suggestWorkArea(['software'])).toBe('bims');
		expect(suggestWorkArea(['Firmware'])).toBe('firmware');
		expect(suggestWorkArea(['analysis'])).toBe('analysis');
		expect(suggestWorkArea(['data'])).toBe('analysis');
		for (const t of ['sop', 'wi', 'doc']) expect(suggestWorkArea([t])).toBe('docs');
	});

	it('suggests nothing for unrelated or missing tags', () => {
		expect(suggestWorkArea(['equipment', 'qms'])).toBeNull();
		expect(suggestWorkArea([])).toBeNull();
		expect(suggestWorkArea(null)).toBeNull();
		expect(suggestWorkArea(['docs-review'])).toBeNull();
	});
});

describe('checkSpawnWorkArea', () => {
	beforeEach(() => findById.mockReset());

	it('404 when the item does not exist', async () => {
		findById.mockResolvedValue(null);
		expect(await checkSpawnWorkArea(admin, 'nope')).toMatchObject({ ok: false, status: 404 });
	});

	it("checks the item's own area", async () => {
		findById.mockResolvedValue({ workArea: 'firmware' });
		expect(await checkSpawnWorkArea(user('agent:run'), 't1')).toMatchObject({ ok: false, status: 403, code: 'no_area_permission' });
		expect(await checkSpawnWorkArea(user('agent:run', 'agent:run:firmware'), 't1')).toEqual({ ok: true, workArea: 'firmware' });
	});

	it('treats an item with no area as none', async () => {
		findById.mockResolvedValue({});
		expect(await checkSpawnWorkArea(user('agent:run'), 't1')).toEqual({ ok: true, workArea: 'none' });
	});

	it('checks the override, not the item, when one is sent', async () => {
		findById.mockResolvedValue({ workArea: 'none' });
		expect(await checkSpawnWorkArea(user('agent:run'), 't1', 'analysis')).toMatchObject({ ok: false, status: 403 });
		findById.mockResolvedValue({ workArea: 'analysis' });
		expect(await checkSpawnWorkArea(user('agent:run'), 't1', 'docs')).toEqual({ ok: true, workArea: 'docs' });
	});

	it('400 for an override that is not an area', async () => {
		findById.mockResolvedValue({ workArea: 'none' });
		expect(await checkSpawnWorkArea(admin, 't1', 'production')).toMatchObject({ ok: false, status: 400 });
	});
});

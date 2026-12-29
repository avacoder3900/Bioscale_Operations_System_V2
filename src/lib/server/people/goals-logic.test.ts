import { describe, it, expect } from 'vitest';
import { applyGoalSave, cleanEstimateDays, cleanGoalText, goalAccess, GOAL_REVISIONS_MAX, GOAL_TEXT_MAX } from './goals-logic';

const NOW = new Date('2026-12-29T15:00:00Z');
let n = 0;
const id = () => `r${++n}`;

describe('cleanGoalText', () => {
	it('trims, caps and fills blanks', () => {
		const g = cleanGoalText({ strengths: '  CAD \r\n soldering ', weaknesses: 42 as any, growth: 'x'.repeat(GOAL_TEXT_MAX + 10) });
		expect(g.strengths).toBe('CAD \n soldering');
		expect(g.weaknesses).toBe('');
		expect(g.growth).toHaveLength(GOAL_TEXT_MAX);
		expect(cleanGoalText(null)).toEqual({ strengths: '', weaknesses: '', growth: '' });
	});
});

describe('applyGoalSave', () => {
	it('stores the first save with one dated revision', () => {
		const g = applyGoalSave(undefined, { strengths: 'CAD', weaknesses: 'Statistics', growth: 'Firmware' }, 'intern1', NOW, id)!;
		expect(g).toMatchObject({ strengths: 'CAD', weaknesses: 'Statistics', growth: 'Firmware', updatedAt: NOW });
		expect(g.revisions).toHaveLength(1);
		expect(g.revisions[0]).toMatchObject({ growth: 'Firmware', savedAt: NOW, savedBy: 'intern1' });
	});
	it('adds a revision when something changes and keeps the old ones', () => {
		const first = applyGoalSave(undefined, { growth: 'Firmware' }, 'intern1', NOW, id)!;
		const later = new Date('2027-02-01T15:00:00Z');
		const second = applyGoalSave(first, { growth: 'Firmware and assay chemistry' }, 'intern1', later, id)!;
		expect(second.revisions.map((r) => r.growth)).toEqual(['Firmware', 'Firmware and assay chemistry']);
		expect(second.updatedAt).toBe(later);
	});
	it('returns null when nothing changed', () => {
		const first = applyGoalSave(undefined, { growth: 'Firmware' }, 'intern1', NOW, id)!;
		expect(applyGoalSave(first, { growth: ' Firmware ', strengths: '', weaknesses: '' }, 'intern1', NOW, id)).toBeNull();
		expect(applyGoalSave(undefined, {}, 'intern1', NOW, id)).toBeNull();
	});
	it('drops the oldest revisions past the cap', () => {
		let g: any = undefined;
		for (let i = 0; i < GOAL_REVISIONS_MAX + 5; i++) g = applyGoalSave(g, { growth: `v${i}` }, 'intern1', NOW, id);
		expect(g.revisions).toHaveLength(GOAL_REVISIONS_MAX);
		expect(g.revisions[0].growth).toBe('v5');
	});
});

describe('goalAccess', () => {
	it('lets a person read and edit their own', () => {
		expect(goalAccess('u1', 'u1', false)).toEqual({ canRead: true, canEdit: true });
	});
	it('lets a manager read but not edit someone else', () => {
		expect(goalAccess('m', 'u1', true)).toEqual({ canRead: true, canEdit: false });
	});
	it('gives anyone else nothing', () => {
		expect(goalAccess('u2', 'u1', false)).toEqual({ canRead: false, canEdit: false });
		expect(goalAccess('', '', false)).toEqual({ canRead: false, canEdit: false });
	});
});

describe('cleanEstimateDays', () => {
	it('accepts a sensible number of days', () => {
		expect(cleanEstimateDays('0.5')).toBe(0.5);
		expect(cleanEstimateDays(2)).toBe(2);
		expect(cleanEstimateDays('0.1')).toBe(0.25);
		expect(cleanEstimateDays('1.3')).toBe(1.25);
	});
	it('refuses anything else', () => {
		for (const v of ['', 'soon', 0, -1, 31, null, undefined]) expect(cleanEstimateDays(v)).toBeNull();
	});
});

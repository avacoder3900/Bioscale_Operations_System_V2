/** Hub PRD 30 Amendment 1 (R14, R17): who reviews. Admin or manager does not grant it. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ setting: null as any, users: [] as any[], audits: [] as any[] }));
vi.mock('$lib/server/db', () => ({
	connectDB: async () => {},
	generateId: () => 'id1',
	AuditLog: { create: async (row: any) => void state.audits.push(row) },
	HubSetting: {
		findById: () => ({ select: () => ({ lean: async () => state.setting }) }),
		updateOne: async (_q: any, u: any) => void (state.setting = { ...(state.setting ?? {}), ...u.$set })
	},
	User: { find: () => ({ select: () => ({ lean: async () => state.users }) }) }
}));

import { DEFAULT_REVIEWERS, isReviewer, isReviewerOf, reviewerPeople, reviewers, reviewersOf, ReviewersError, setReviewers } from './reviewers';

const admin = { _id: 'u2', username: 'alejandro', isActive: true, roles: [{ permissions: ['admin:full', 'list:manage'] }] };
const jacob = { _id: 'u1', username: 'jacob', isActive: true, roles: [{ permissions: ['admin:full'] }] };

beforeEach(() => Object.assign(state, { setting: null, users: [jacob, admin, { _id: 'u3', username: 'Rachel' }], audits: [] }));

describe('reviewersOf', () => {
	it('is jacob when nothing is stored', () => {
		expect(DEFAULT_REVIEWERS).toEqual(['jacob']);
		expect(reviewersOf(null)).toEqual(['jacob']);
		expect(reviewersOf({})).toEqual(['jacob']);
		expect(reviewersOf({ reviewers: 'jacob' })).toEqual(['jacob']);
	});
	it('reads the stored list, cleaned; an empty list means nobody', () => {
		expect(reviewersOf({ reviewers: [' Jacob ', 'ALEJANDRO', 'jacob', 7, ''] })).toEqual(['jacob', 'alejandro']);
		expect(reviewersOf({ reviewers: [] })).toEqual([]);
	});
});

describe('isReviewer: the single test', () => {
	it('is true for a named reviewer only; an admin or a list manager who is not named is not one', async () => {
		expect(await isReviewer(jacob)).toBe(true);
		expect(await isReviewer(admin)).toBe(false);
		expect(await isReviewer(null)).toBe(false);
		expect(await isReviewer({ username: '' })).toBe(false);
	});
	it('follows the setting', async () => {
		state.setting = { reviewers: ['alejandro'] };
		expect(await isReviewer(admin)).toBe(true);
		expect(await isReviewer(jacob)).toBe(false);
		expect(await reviewers()).toEqual(['alejandro']);
	});
	it('never an inactive account, and the name is matched whatever its case', () => {
		expect(isReviewerOf({ username: 'jacob', isActive: false }, ['jacob'])).toBe(false);
		expect(isReviewerOf({ username: 'Jacob' }, ['jacob'])).toBe(true);
	});
	it('reviewerPeople are the active users the setting names, in its order', async () => {
		state.setting = { reviewers: ['rachel', 'gone', 'jacob'] };
		expect(await reviewerPeople()).toEqual([{ _id: 'u3', username: 'Rachel' }, { _id: 'u1', username: 'jacob' }]);
	});
});

describe('setReviewers (R17)', () => {
	it('stores the names and writes the old and new list to the audit log', async () => {
		expect(await setReviewers(['Jacob', 'rachel'], { _id: 'u2', username: 'alejandro' })).toEqual(['jacob', 'rachel']);
		expect(state.setting.reviewers).toEqual(['jacob', 'rachel']);
		expect(state.audits).toHaveLength(1);
		expect(state.audits[0]).toMatchObject({ tableName: 'hub_settings', recordId: 'hub', action: 'UPDATE', oldData: { reviewers: ['jacob'] }, newData: { reviewers: ['jacob', 'rachel'], actorId: 'u2' }, changedBy: 'alejandro' });
	});
	it('refuses a name that is not an active user, and anything that is not a list', async () => {
		await expect(setReviewers(['ghost'], { _id: 'u2', username: 'alejandro' })).rejects.toBeInstanceOf(ReviewersError);
		await expect(setReviewers('jacob', { _id: 'u2', username: 'alejandro' })).rejects.toBeInstanceOf(ReviewersError);
		expect(state.audits).toHaveLength(0);
		expect(state.setting).toBeNull();
	});
});

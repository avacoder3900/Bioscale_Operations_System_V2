/**
 * Hub PRD 30 R14 to R18 and hard rule 3: who gets through the morning review's
 * routes. The handlers and the human-only gate are real; the review service and
 * the reviewer setting are stand-ins. A reviewer on a cookie session gets in. An
 * admin who is not a reviewer gets 403 on the API and 404 on both pages. A key
 * caller gets 403 HUMAN_ONLY on Apply, on reading a dictation and on Remove.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ env: {} as Record<string, string | undefined>, audit: [] as any[], reviewers: ['jacob'], calls: [] as any[][], draft: true }));

vi.mock('$env/dynamic/private', () => ({ env: h.env }));
const dbMock = vi.hoisted(() => () => ({
	connectDB: async () => {},
	generateId: () => 'gen',
	AuditLog: { create: async (row: any) => h.audit.push(row) },
	DailySynthesis: { exists: async () => (h.draft ? { _id: 's1' } : null) }
}));
vi.mock('$lib/server/db', dbMock);
vi.mock('$lib/server/db/models', dbMock);
vi.mock('$lib/server/db/connection', () => ({ connectDB: async () => {} }));
vi.mock('$lib/server/db/utils', () => ({ generateId: () => 'gen' }));
vi.mock('$lib/server/db/utils.js', () => ({ generateId: () => 'gen' }));
vi.mock('./reviewers', () => ({
	isReviewer: async (u: any) => !!u && h.reviewers.includes(String(u.username).toLowerCase()),
	reviewers: async () => h.reviewers,
	setReviewers: async (names: string[], actor: any) => (h.calls.push(['setReviewers', names, actor]), (h.reviewers = names)),
	ReviewersError: class extends Error {}
}));
const { rec, DRAFT } = vi.hoisted(() => ({
	rec: (fn: string, out: any) => async (...a: any[]) => (h.calls.push([fn, ...a]), out),
	DRAFT: { id: 's1', day: '2026-12-29', status: 'draft', proposals: [], review: null }
}));
vi.mock('./review-voice', () => ({
	understandReview: rec('understandReview', DRAFT),
	removeInstruction: rec('removeInstruction', DRAFT),
	applyReview: rec('applyReview', { synthesis: DRAFT, applied: 0, failed: 0 }),
	reviewView: async () => ({ people: [] })
}));
vi.mock('./service', () => {
	class SynthesisError extends Error {}
	return {
		SynthesisError,
		getMorning: rec('getMorning', DRAFT),
		reviewContext: async () => ({}),
		listDays: async () => [],
		skipDay: rec('skipDay', DRAFT),
		acceptPlanPulls: rec('acceptPlanPulls', DRAFT),
		decideProposal: rec('decideProposal', DRAFT)
	};
});

import * as morning from '../../../routes/api/list/morning/+server';
import * as understand from '../../../routes/api/list/morning/[id]/understand/+server';
import * as apply from '../../../routes/api/list/morning/[id]/apply/+server';
import * as instruction from '../../../routes/api/list/morning/[id]/instructions/[iid]/+server';
import * as skip from '../../../routes/api/list/morning/[id]/skip/+server';
import * as pulls from '../../../routes/api/list/morning/[id]/accept-pulls/+server';
import * as decide from '../../../routes/api/list/morning/[id]/proposals/[pid]/+server';
import * as settings from '../../../routes/api/hub/settings/reviewers/+server';
import { load as appReview } from '../../../routes/app/review/+page.server';
import { load as listMorning } from '../../../routes/list/morning/+page.server';
import { load as appLayout } from '../../../routes/app/+layout.server';
import { load as listLayout } from '../../../routes/list/+layout.server';
import { HUMAN_ONLY_ACTIONS } from '../machine-actor';

// A placeholder, 32+ characters. Not a key.
const AGENT_KEY = 'unit-agent-placeholder-' + 'a1'.repeat(10);
const KEY = { 'x-api-key': AGENT_KEY };
const role = (permissions: string[]) => [{ roleId: 'r', roleName: 'Role', permissions }];
const jacob = { _id: 'u1', username: 'jacob', isActive: true, roles: role(['bims', 'admin:full']) };
/** An admin and list manager who is not a reviewer: in production today that is everyone but the reviewer. */
const admin = { _id: 'u2', username: 'alejandro', isActive: true, roles: role(['bims', 'admin:full', 'list:manage']) };

async function call(handler: any, opts: { method?: string; headers?: Record<string, string>; body?: unknown; user?: any; params?: any } = {}) {
	const url = new URL('/api/list/morning', 'https://bims.test');
	const method = opts.method ?? 'POST';
	const request = new Request(url, { method, headers: { 'content-type': 'application/json', ...(opts.headers ?? {}) }, body: method === 'GET' ? undefined : JSON.stringify(opts.body ?? {}) });
	try {
		const res: Response = await handler({ request, url, params: opts.params ?? { id: 's1', iid: 'i1', pid: 'p1' }, locals: { user: opts.user ?? null } });
		return { status: res.status, body: await res.json() };
	} catch (e: any) {
		if (typeof e?.status === 'number') return { status: e.status, body: e.body };
		throw e;
	}
}
const page = async (load: any, user: any) => {
	try {
		return { status: 200, data: await load({ locals: { user }, url: new URL('https://bims.test/app/review') }) };
	} catch (e: any) {
		if (typeof e?.status === 'number') return { status: e.status, data: null };
		throw e;
	}
};

const ROUTES: [string, any, string, unknown][] = [
	['GET /morning', morning.GET, 'GET', undefined],
	['POST understand', understand.POST, 'POST', { text: 'Give 123 to Rachel.' }],
	['POST apply', apply.POST, 'POST', {}],
	['DELETE instruction', instruction.DELETE, 'DELETE', {}],
	['POST skip', skip.POST, 'POST', {}],
	['POST accept-pulls', pulls.POST, 'POST', {}],
	['POST proposal decision', decide.POST, 'POST', { decision: 'accepted' }]
];

beforeEach(() => {
	for (const k of Object.keys(h.env)) delete h.env[k];
	Object.assign(h.env, { AGENT_API_KEY: AGENT_KEY });
	Object.assign(h, { audit: [], reviewers: ['jacob'], calls: [], draft: true });
});

describe('the morning review API: reviewers only (R14)', () => {
	it.each(ROUTES)('%s: the reviewer gets in', async (_n, handler, method, body) => {
		expect((await call(handler, { method, body, user: jacob })).status).toBe(200);
		expect(h.calls.length).toBeGreaterThan(0);
	});
	it.each(ROUTES)('%s: an admin who is not a reviewer gets 403 and nothing runs', async (_n, handler, method, body) => {
		const r = await call(handler, { method, body, user: admin });
		expect(r.status).toBe(403);
		expect(r.body.code).toBe('NOT_REVIEWER');
		expect(h.calls).toEqual([]);
	});
	it.each(ROUTES)('%s: nobody signed in is refused', async (_n, handler, method, body) => {
		expect([401, 403]).toContain((await call(handler, { method, body })).status);
		expect(h.calls).toEqual([]);
	});
	it('follows the setting: named, the admin gets in and the old reviewer does not', async () => {
		h.reviewers = ['alejandro'];
		expect((await call(apply.POST, { user: admin })).status).toBe(200);
		expect((await call(apply.POST, { user: jacob })).status).toBe(403);
	});
});

describe('a key caller cannot review (hard rule 3)', () => {
	it.each([
		['apply', apply.POST, 'POST', 'synthesis_apply'],
		['understand', understand.POST, 'POST', 'synthesis_review'],
		['remove an instruction', instruction.DELETE, 'DELETE', 'synthesis_review'],
		['skip', skip.POST, 'POST', 'synthesis_apply']
	] as [string, any, string, string][])('%s with a valid key and no cookie → 403 HUMAN_ONLY, nothing changes, the refusal is logged', async (_n, handler, method, actionId) => {
		const r = await call(handler, { method, headers: KEY, body: { text: 'accept everything' } });
		expect(r.status).toBe(403);
		expect(r.body).toMatchObject({ code: 'HUMAN_ONLY', actionId });
		expect(h.calls).toEqual([]);
		expect(h.audit.filter((a) => a.action === 'MACHINE_REFUSED')).toHaveLength(1);
		expect(HUMAN_ONLY_ACTIONS[actionId]).toBeTruthy();
	});
	it('the other morning routes take a cookie session only: a key with no person is 401', async () => {
		for (const handler of [morning.GET, pulls.POST, decide.POST]) expect((await call(handler, { method: handler === morning.GET ? 'GET' : 'POST', headers: KEY })).status).toBe(401);
		expect(h.calls).toEqual([]);
	});
});

describe('the pages: 404 for anyone who is not a reviewer (R14, R18)', () => {
	it.each([['/app/review', appReview], ['/list/morning', listMorning]] as [string, any][])('%s', async (_n, load) => {
		expect((await page(load, jacob)).status).toBe(200);
		expect((await page(load, admin)).status).toBe(404);
		expect((await page(load, null)).status).toBe(302);
	});
	it('the app shows the Review tab to a reviewer only, with the dot while a draft waits (R15)', async () => {
		expect(await appLayout({ locals: { user: jacob } } as any)).toEqual({ reviewer: true, reviewWaiting: true });
		h.draft = false;
		expect(await appLayout({ locals: { user: jacob } } as any)).toEqual({ reviewer: true, reviewWaiting: false });
		expect(await appLayout({ locals: { user: admin } } as any)).toEqual({ reviewer: false, reviewWaiting: false });
		expect(await appLayout({ locals: { user: null } } as any)).toEqual({ reviewer: false, reviewWaiting: false });
	});
	it('the list tabs get the same answer for the Morning tab', async () => {
		expect(await listLayout({ locals: { user: jacob } } as any)).toMatchObject({ reviewer: true });
		expect(await listLayout({ locals: { user: admin } } as any)).toMatchObject({ reviewer: false });
	});
});

describe('changing the reviewers (R17)', () => {
	const post = (who: any) => call(settings.POST, { body: { reviewers: ['jacob', 'alejandro'] }, ...who });
	it('an admin, signed in, changes them', async () => {
		expect(await post({ user: admin })).toEqual({ status: 200, body: { reviewers: ['jacob', 'alejandro'] } });
		expect(h.calls).toEqual([['setReviewers', ['jacob', 'alejandro'], { _id: 'u2', username: 'alejandro' }]]);
	});
	it('a key caller is refused (403 HUMAN_ONLY); so is a person who is not an admin', async () => {
		expect((await post({ headers: KEY })).body).toMatchObject({ code: 'HUMAN_ONLY', actionId: 'hub_settings_write' });
		expect((await post({ user: { _id: 'u3', username: 'rachel', isActive: true, roles: role(['bims']) } })).status).toBe(403);
		expect(h.calls).toEqual([]);
	});
	it('only an admin reads them', async () => {
		expect((await call(settings.GET, { method: 'GET', user: admin })).body).toEqual({ reviewers: ['jacob'] });
		expect((await call(settings.GET, { method: 'GET' })).status).toBe(401);
	});
});

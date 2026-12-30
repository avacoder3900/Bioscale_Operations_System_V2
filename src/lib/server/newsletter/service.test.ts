/**
 * generateNewsletter with the database and the model call replaced: the draft
 * is written whether the model answers, fails or is not configured, and a
 * published week is never rewritten.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const state = vi.hoisted(() => ({
	existing: null as any,
	saved: null as any,
	filter: null as any,
	opts: null as any,
	audits: [] as any[],
	queried: [] as string[],
	daily: [] as any[],
	writeIssue: null as any
}));

vi.mock('$lib/server/db', () => {
	const chain = (rows: any) => {
		const q: any = { select: () => q, sort: () => q, limit: () => q, lean: () => Promise.resolve(rows) };
		return q;
	};
	const at = (day: string) => new Date(`${day}T20:00:00Z`);
	return {
		connectDB: async () => {},
		generateId: () => 'new-id',
		AuditLog: { create: async (d: any) => void state.audits.push(d) },
		VoiceMemo: {
			find: () => {
				state.queried.push('voice_memos');
				return chain([{ _id: 'e1', kind: 'eod', speaker: { username: 'jacob' }, transcript: 'Cut the shim.', recordedAt: at('2026-12-22') }]);
			}
		},
		PlanningDocument: { find: () => (state.queried.push('planning_documents'), chain([])) },
		DailySynthesis: { find: () => chain(state.daily ?? []) },
		KanbanTask: {
			find: (f: any) => {
				state.queried.push('kanban_tasks');
				return chain(f.$and ? [{ _id: 't1', title: 'Cut aluminum shim on the Cricut', listStatus: 'done', completedDate: at('2026-12-23') }] : []);
			}
		},
		Newsletter: {
			findOne: () => chain(state.existing),
			findOneAndUpdate: (filter: any, update: any, opts: any) => {
				state.filter = filter;
				state.opts = opts;
				state.saved = { ...update.$setOnInsert, ...update.$set };
				return chain(state.existing?.status === 'published' ? null : state.saved);
			}
		}
	};
});
vi.mock('./llm', async (orig) => ({ ...(await orig<typeof import('./llm')>()), writeIssue: (m: any) => state.writeIssue(m) }));

import { generateNewsletter, NewsletterError } from './service';

const actor = { _id: 'u1', username: 'jacob' };
const KEY = process.env.ANTHROPIC_API_KEY;

beforeEach(() => {
	Object.assign(state, { existing: null, saved: null, filter: null, opts: null, audits: [], queried: [], writeIssue: vi.fn() });
	vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
	if (KEY === undefined) delete process.env.ANTHROPIC_API_KEY;
	else process.env.ANTHROPIC_API_KEY = KEY;
	vi.restoreAllMocks();
});

describe('generateNewsletter', () => {
	it('writes a plain listing as a draft when no model key is set, without calling the model', async () => {
		delete process.env.ANTHROPIC_API_KEY;
		const n = await generateNewsletter({ week: '2026-12-24', actor, trigger: 'manual' });
		expect(state.writeIssue).not.toHaveBeenCalled();
		expect(n).toMatchObject({ id: 'new-id', week: '2026-12-21', weekEnd: '2026-12-27', status: 'draft', llmUsed: false, title: 'Week of December 21, 2026' });
		expect(n.llmError).toMatch(/No model key/);
		expect(n.markdown).toContain('## What Changed');
		expect(n.markdown).toContain('Cut aluminum shim on the Cricut');
		expect(n.sources.map((s: any) => s.kind)).toEqual(['eod', 'task']);
		expect(state.opts.upsert).toBe(true);
		expect(state.audits).toHaveLength(1);
		expect(state.audits[0]).toMatchObject({ tableName: 'newsletters', action: 'INSERT', changedBy: 'jacob' });
	});

	it('uses the model once when a key is set and keeps its source links', async () => {
		process.env.ANTHROPIC_API_KEY = 'test-key';
		state.writeIssue.mockResolvedValue({
			model: 'test-model',
			issue: { whatChanged: [{ change: 'The rail shim is now aluminum.', history: 'The notes do not say why.', blastRadius: 'Not stated. Ask jacob.', refs: ['S2'] }], topExperiment: null, decisions: [], comingUp: [] }
		});
		const n = await generateNewsletter({ week: '2026-12-21', actor, trigger: 'cron' });
		expect(state.writeIssue).toHaveBeenCalledTimes(1);
		expect(n.llmUsed).toBe(true);
		expect(n.llmError).toBeNull();
		expect(state.saved.model).toBe('test-model');
		expect(n.markdown).toContain('- **The rail shim is now aluminum.** Why: The notes do not say why. Blast Radius: Not stated. Ask jacob. ([Cut aluminum shim on the Cricut](/list/item/t1))');
	});

	it('falls back to the plain listing and records why when the model call fails', async () => {
		process.env.ANTHROPIC_API_KEY = 'test-key';
		state.writeIssue.mockRejectedValue(new Error('overloaded'));
		const n = await generateNewsletter({ week: '2026-12-21', actor, trigger: 'cron' });
		expect(n.status).toBe('draft');
		expect(n.llmUsed).toBe(false);
		expect(n.llmError).toBe('overloaded');
		expect(n.markdown).toContain('### Finished Tasks');
		expect(n.markdown).toContain('the summary could not be written');
	});

	it('rewrites an existing draft in place', async () => {
		delete process.env.ANTHROPIC_API_KEY;
		state.existing = { _id: 'old-id', status: 'draft' };
		const n = await generateNewsletter({ week: '2026-12-21', actor, trigger: 'manual' });
		expect(n.id).toBe('old-id');
		expect(state.filter).toEqual({ _id: 'old-id', status: { $ne: 'published' } });
		expect(state.opts.upsert).toBe(false);
		expect(state.saved).toMatchObject({ editedAt: null, editedBy: null });
		expect(state.audits[0].action).toBe('UPDATE');
	});

	it('refuses to rewrite a published week', async () => {
		state.existing = { _id: 'old-id', status: 'published' };
		await expect(generateNewsletter({ week: '2026-12-21', actor, trigger: 'manual' })).rejects.toMatchObject({ code: 'PUBLISHED' });
		expect(state.saved).toBeNull();
		expect(state.audits).toEqual([]);
	});

	it('rejects a week that is not a date', async () => {
		await expect(generateNewsletter({ week: 'next friday', actor, trigger: 'manual' })).rejects.toBeInstanceOf(NewsletterError);
	});

	it('reads only voice memos, plans and tasks', async () => {
		delete process.env.ANTHROPIC_API_KEY;
		await generateNewsletter({ week: '2026-12-21', actor, trigger: 'manual' });
		expect([...new Set(state.queried)].sort()).toEqual(['kanban_tasks', 'planning_documents', 'voice_memos']);
	});
});

/**
 * Morning ranking pass (hub PRD 13 §6.1–6.3): scores every open item on a
 * person's list 0–100 with a one-sentence reason. With ANTHROPIC_API_KEY set
 * the scores come from one model call per person; without it (or at the cost
 * cap, or when the call fails) from the rule in rank-logic.ts.
 *
 * The pass writes only listPriority, priorityReason, rankedAt and rankedBy on
 * items (no activity or audit entries — it would flood both) and one
 * list_rank_runs row per person. Nothing a model returns can do more than set
 * that number and that sentence.
 */
import Anthropic from '@anthropic-ai/sdk';
import mongoose from 'mongoose';
import { connectDB, KanbanTask, ListRankRun, User, generateId } from '$lib/server/db';
import { dateKey, weekday } from '$lib/server/cleaning/recurrence';
import { deriveListStatus } from '$lib/shared/list-status';
import { effectiveListStatus, isOpenStatus, mapListItem, rankingEnabled, type Actor, type ListItem } from './logic.js';
import { loadPersonList } from './service.js';
import { costUsd, NoRetryError, scoreItems, type LinkedItem, type ModelCall, type RankItem, type RankStatus } from './rank-logic.js';

export type RankErrorCode = 'FORBIDDEN' | 'LIMIT' | 'NOT_FOUND' | 'FAILED';
export const RANK_FAILED_MESSAGE = 'Ranking failed. The list is in its last order.';

/** `code` for callers; `status` is the HTTP status the API answers with (R45). */
export class RankError extends Error {
	code: RankErrorCode;
	status: number;
	constructor(code: RankErrorCode, message: string) {
		super(message);
		this.name = 'RankError';
		this.code = code;
		this.status = code === 'FORBIDDEN' ? 403 : code === 'LIMIT' ? 429 : code === 'NOT_FOUND' ? 404 : 500;
	}
}

export const MANUAL_RERANK_LIMIT = 6;
export const MODEL_CALL_LIMIT = 40;
const OPEN_LEGACY = ['captured', 'processed', 'icebox', 'ready', 'wip', 'waiting', 'blocked', 'review'];
const LIVE_SESSIONS = ['requested', 'claimed', 'starting', 'running'];
const MODEL_TIMEOUT_MS = 90_000;

const num = (v: string | undefined): number | null => {
	if (v === undefined || v.trim() === '') return null;
	const n = Number(v);
	return Number.isFinite(n) && n >= 0 ? n : null;
};

/** Settings, read on every run so a changed env needs no code change. */
export function rankConfig() {
	return {
		model: process.env.LIST_RANK_MODEL || 'claude-sonnet-5-6',
		capUsd: num(process.env.LIST_RANK_DAILY_CAP_USD) ?? 2,
		priceIn: num(process.env.LIST_RANK_PRICE_IN_PER_MTOK),
		priceOut: num(process.env.LIST_RANK_PRICE_OUT_PER_MTOK),
		hasKey: !!process.env.ANTHROPIC_API_KEY,
		enabled: rankingEnabled()
	};
}

let _client: Anthropic | null = null;
function getClient(): Anthropic {
	if (_client) return _client;
	// Retries are done here (one, after 2 s — R13), not by the SDK.
	_client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 0, timeout: MODEL_TIMEOUT_MS });
	return _client;
}

/** One model call. The request body and the key are never logged. */
function anthropicCall(model: string): ModelCall {
	return async (system, user) => {
		let response: Anthropic.Message;
		try {
			response = await getClient().messages.create({
				model,
				max_tokens: 16000,
				system,
				// Scoring a short list is routine work; thinking stays adaptive (the model's default).
				output_config: { effort: 'low' } as any,
				messages: [{ role: 'user', content: user }]
			});
		} catch (e) {
			if (e instanceof Anthropic.AuthenticationError) throw new NoRetryError('The Anthropic API key was rejected.');
			if (e instanceof Anthropic.BadRequestError) throw new NoRetryError(`The ranking request was rejected (${e.status}).`);
			if (e instanceof Anthropic.RateLimitError) throw new Error('The ranking model is rate limited.');
			if (e instanceof Anthropic.APIConnectionTimeoutError) throw new Error('The ranking model timed out.');
			if (e instanceof Anthropic.APIError) throw new Error(`The ranking model failed (${e.status ?? 'network'}).`);
			throw new Error('The ranking model call failed.');
		}
		const reply = {
			text: response.content.find((b): b is Anthropic.TextBlock => b.type === 'text')?.text ?? '',
			model: response.model,
			inputTokens: response.usage?.input_tokens ?? 0,
			outputTokens: response.usage?.output_tokens ?? 0
		};
		if ((response.stop_reason as string) === 'refusal') throw new NoRetryError('The ranking model declined the request.');
		if (response.stop_reason === 'max_tokens') throw new NoRetryError('The ranking reply was cut off.');
		return reply;
	};
}

/** Today's spend and model-call count across all people (R11). */
export async function rankBudget(day: string = dateKey(new Date())) {
	await connectDB();
	const cfg = rankConfig();
	const rows = (await ListRankRun.find({ day }).select('costUsd model').lean()) as any[];
	const spentUsd = Math.round(rows.reduce((s, r) => s + (Number(r.costUsd) || 0), 0) * 1e6) / 1e6;
	const calls = rows.filter((r) => r.model).length;
	const priced = cfg.priceIn !== null && cfg.priceOut !== null;
	const capReached = spentUsd >= cfg.capUsd || (!priced && calls >= MODEL_CALL_LIMIT);
	return { day, spentUsd, capUsd: cfg.capUsd, calls, priced, capReached };
}

/** Rank runs for a lab day, newest first, with their total cost. */
export async function rankRuns(day: string = dateKey(new Date())) {
	await connectDB();
	const runs = (await ListRankRun.find({ day }).sort({ startedAt: -1 }).limit(500).lean()) as any[];
	const totalCostUsd = Math.round(runs.reduce((s, r) => s + (Number(r.costUsd) || 0), 0) * 1e6) / 1e6;
	return { runs: runs.map((r) => ({ ...r, id: String(r._id) })), totalCostUsd };
}

const statusOf = (t: any): string => (t ? (t.assignee?._id ? effectiveListStatus(t) : deriveListStatus(t)) : 'done');

/** A person's open items with everything the pass may look at (R5). */
async function loadRankItems(userId: string, now: Date): Promise<RankItem[]> {
	const tasks = (await KanbanTask.find({ 'assignee._id': userId, archived: { $ne: true }, status: { $in: OPEN_LEGACY } })
		.select('title description status listStatus assignee project tags dueDate workMode onListSince statusChangedAt createdAt managerPinned routine source sourceRef waitingOn waitingReason blockedReason links')
		.lean()) as any[];
	const open = tasks.filter((t) => isOpenStatus(effectiveListStatus(t)));
	if (!open.length) return [];
	const ids = open.map((t) => String(t._id));

	// Links are stored one-way; the reverse direction is read from the other task.
	const inverse = (await KanbanTask.find({ 'links.taskId': { $in: ids } }).select('title status listStatus assignee archived links').lean()) as any[];
	const targetIds = [...new Set(open.flatMap((t) => (t.links ?? []).map((l: any) => String(l.taskId))))];
	const targets = targetIds.length
		? ((await KanbanTask.find({ _id: { $in: targetIds } }).select('title status listStatus assignee archived').lean()) as any[])
		: [];
	const byId = new Map<string, any>([...targets, ...inverse].map((t) => [String(t._id), t]));
	const linked = (id: string): LinkedItem | null => {
		const t = byId.get(id);
		return t ? { title: String(t.title ?? ''), status: t.archived ? 'done' : statusOf(t) } : null;
	};

	let sessions = new Set<string>();
	try {
		const rows = await mongoose.connection.db!
			.collection('agent_sessions')
			.find({ taskId: { $in: ids }, status: { $in: LIVE_SESSIONS } } as any)
			.project({ taskId: 1 })
			.toArray();
		sessions = new Set(rows.map((r: any) => String(r.taskId)));
	} catch {
		// No sessions collection: nobody has an agent working.
	}

	return open.map((t) => {
		const id = String(t._id);
		const item = mapListItem(t, now);
		const blockedBy: LinkedItem[] = [];
		const blocks: LinkedItem[] = [];
		for (const l of t.links ?? []) {
			const other = linked(String(l.taskId));
			if (!other) continue;
			if (l.type === 'blocked_by') blockedBy.push(other);
			if (l.type === 'blocks') blocks.push(other);
		}
		for (const o of inverse) {
			if (String(o._id) === id) continue;
			for (const l of o.links ?? []) {
				if (String(l.taskId) !== id) continue;
				const other = linked(String(o._id))!;
				if (l.type === 'blocks') blockedBy.push(other);
				if (l.type === 'blocked_by') blocks.push(other);
			}
		}
		// A triage item is date-bound like routine work (R30).
		const triageDay = item.source === 'system:triage' ? (/(\d{4}-\d{2}-\d{2})$/.exec(item.sourceRef ?? '')?.[1] ?? null) : null;
		return {
			id,
			title: item.title,
			description: item.description,
			project: item.project,
			tags: item.tags,
			dueDate: item.dueDate,
			daysOnList: item.daysOnList,
			status: item.listStatus as RankStatus,
			waitingOn: item.waitingOn,
			waitingReason: item.waitingReason,
			workMode: item.workMode,
			pinned: item.managerPinned,
			isRoutine: !!item.routine || !!triageDay,
			occurrenceDate: item.routine?.occurrenceDate || triageDay,
			hasActiveSession: sessions.has(id),
			blockedBy,
			blocks
		};
	});
}

export type RankRunSummary = { mode: 'ai' | 'rule'; costUsd: number; itemCount: number; ok: boolean; error: string | null };

/**
 * Rank one person's open items (R1). Returns null when they have none (R3:
 * skipped, no run row). A manual re-rank of one person is limited to 6 a lab
 * day and clears the day's hand order (R17).
 */
export async function rankPersonList(
	userId: string,
	opts: { trigger: 'cron' | 'manual'; by?: string; scope?: 'person' | 'all'; callModel?: ModelCall | null } = { trigger: 'manual' }
): Promise<{ items: ListItem[]; run: RankRunSummary } | null> {
	await connectDB();
	const uid = String(userId ?? '');
	const user: any = uid ? await User.findById(uid).select('_id isActive').lean() : null;
	if (!user || user.isActive === false) throw new RankError('NOT_FOUND', 'Person not found.');

	const startedAt = new Date();
	const day = dateKey(startedAt);
	const scope = opts.scope ?? 'person';
	const manualOne = opts.trigger === 'manual' && scope === 'person';
	if (manualOne) {
		const used = await ListRankRun.countDocuments({ day, userId: uid, trigger: 'manual', scope: { $ne: 'all' } });
		if (used >= MANUAL_RERANK_LIMIT) {
			throw new RankError('LIMIT', `Re-rank limit reached for today (${MANUAL_RERANK_LIMIT}). Arrange the list by hand.`);
		}
	}

	const items = await loadRankItems(uid, startedAt);
	if (!items.length) return null;

	const cfg = rankConfig();
	let callModel: ModelCall | null = null;
	let ruleNote: string | null = null;
	if (items.length > 1) {
		if (opts.callModel !== undefined) callModel = opts.callModel;
		else if (cfg.hasKey && cfg.enabled) {
			if ((await rankBudget(day)).capReached) ruleNote = 'daily cap reached';
			else callModel = anthropicCall(cfg.model);
		}
	}
	const result = await scoreItems(items, { today: day, callModel, modelName: cfg.model, ruleNote });

	const rankedAt = new Date();
	const rankedBy = result.mode === 'ai' ? `ai:${result.model}` : 'rule';
	const ops = items.map((i) => {
		const s = result.scores.get(i.id)!;
		const update: Record<string, any> = { $set: { listPriority: s.score, priorityReason: s.reason, rankedAt, rankedBy } };
		if (manualOne) update.$unset = { handOrderedOn: '' };
		return { updateOne: { filter: { _id: i.id }, update } };
	});
	// Each item on its own, and no updatedAt bump: ranking is not a change to the item (R10, R45).
	await KanbanTask.bulkWrite(ops as any, { ordered: false, timestamps: false } as any);

	const cost = costUsd(result.inputTokens, result.outputTokens, cfg.priceIn, cfg.priceOut);
	await ListRankRun.create({
		_id: generateId(),
		day,
		userId: uid,
		trigger: opts.trigger,
		scope,
		by: opts.by ?? (opts.trigger === 'cron' ? 'cron' : null),
		mode: result.mode,
		model: result.model,
		itemCount: items.length,
		inputTokens: result.inputTokens,
		outputTokens: result.outputTokens,
		costUsd: cost,
		ok: result.ok,
		error: result.error,
		startedAt,
		finishedAt: new Date()
	});

	return {
		items: await loadPersonList(uid),
		run: { mode: result.mode, costUsd: cost, itemCount: items.length, ok: result.ok, error: result.error }
	};
}

/** Rank every active person who has open items, one at a time (R2). */
export async function rankEveryone(
	opts: { trigger: 'cron' | 'manual'; by?: string; callModel?: ModelCall | null } = { trigger: 'cron' }
): Promise<{ people: number; items: number; mode: 'ai' | 'rule' | 'mixed'; costUsd: number; skipped: number; failed: number }> {
	await connectDB();
	const users = (await User.find({ isActive: { $ne: false } }).select('_id').sort({ username: 1 }).lean()) as any[];
	let people = 0;
	let items = 0;
	let cost = 0;
	let skipped = 0;
	let failed = 0;
	const modes = new Set<string>();
	for (const u of users) {
		try {
			const r = await rankPersonList(String(u._id), { ...opts, scope: 'all' });
			if (!r) {
				skipped++;
				continue;
			}
			people++;
			items += r.run.itemCount;
			cost += r.run.costUsd;
			modes.add(r.run.mode);
		} catch (e) {
			failed++;
			console.error('[list-rank] ranking one person failed', e instanceof Error ? e.message : e);
		}
	}
	return {
		people,
		items,
		mode: modes.size > 1 ? 'mixed' : modes.has('ai') ? 'ai' : 'rule',
		costUsd: Math.round(cost * 1e6) / 1e6,
		skipped,
		failed
	};
}

/** True Monday–Friday in the lab (R18). */
export function isLabWorkingDay(day: string = dateKey(new Date())): boolean {
	const d = weekday(day);
	return d >= 1 && d <= 5;
}

export type { Actor };

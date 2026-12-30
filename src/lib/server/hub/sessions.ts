/**
 * Agent sessions service: the only writer of `agent_sessions` and of the off switch in
 * `hub_settings`. Pure rules live in state.ts; this file applies them to the database.
 * Requirement numbers (R…) are PRD 07 § 6.1 unless they say PRD 09.
 */
import { notifySessionEvent, type SessionEvent } from '$lib/server/push/notify';
import { connectDB, AgentSession, HubSetting, KanbanTask, AuditLog, generateId } from '$lib/server/db';
import { deriveListStatus } from '$lib/shared/list-status';
import { checkTask, spawnRefusal } from '$lib/server/list/task-standard';
import {
	LIVE_STATUSES,
	RUNNER_HELD_STATUSES,
	RUNNER_SILENT_MS,
	RUNNER_SILENT_ERROR,
	UNCLAIMED_MS,
	UNCLAIMED_ERROR,
	EXPIRY_GRACE_MS,
	ENDED_REASONS,
	checkRunnerMove,
	shouldStop,
	finalStatusForEnd,
	expiryFor,
	canStop,
	isFinal,
	isLive
} from './state.js';
import { buildSessionName } from './session-name.js';
import { buildStartPackage } from './start-package.js';
import { applyHandoff } from './handoff.js';
import { buildTeamBrief, type TeamBrief } from './team-brief.js';

export class HubError extends Error {
	constructor(
		public readonly status: number,
		message: string,
		/** Extra fields for the response body (R7 sends the live session). */
		public readonly body: Record<string, unknown> = {}
	) {
		super(message);
	}
}

export type HubActor = { _id: string; username: string };

const NO_HANDOFF = 'No handoff note was written.';
const CLOSED_WITH_RECEIPT = ['ended', 'failed', 'expired'];

const clip = (v: unknown, max: number): string | null => {
	if (typeof v !== 'string' || !v.trim()) return null;
	return v.length > max ? `${v.slice(0, max - 1)}…` : v;
};

async function audit(recordId: string, changedBy: string, action: string, newData: Record<string, unknown>, tableName = 'agent_sessions') {
	try {
		await AuditLog.create({ _id: generateId(), tableName, recordId, action, newData, changedBy, changedAt: new Date() });
	} catch (e) {
		console.warn('[hub] audit write failed:', e instanceof Error ? e.message : e);
	}
}

/** Short, with nothing secret-looking: connection strings and long tokens are hidden. */
export function briefErrorText(e: unknown): string {
	const raw = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
	return (
		raw
			.replace(/mongodb(?:\+srv)?:\/\/\S+/gi, '[hidden]')
			.replace(/[A-Za-z0-9+/_=-]{24,}/g, '[hidden]')
			.replace(/\s+/g, ' ')
			.trim()
			.slice(0, 200) || 'unknown error'
	);
}

const personOf = (v: any): { _id: string | null; username: string } | null =>
	!v ? null : typeof v === 'string' ? { _id: null, username: v } : { _id: v._id ?? null, username: v.username ?? '' };

/** Plain JSON for pages and APIs. `startPackage` only when asked (the runner and the detail view need it). */
export function mapSession(s: any, opts: { withStartPackage?: boolean } = {}) {
	const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : null);
	const out: Record<string, unknown> = {
		id: String(s._id),
		taskId: s.taskId,
		kind: s.kind === 'review' ? 'review' : 'task',
		draftId: s.draftId ?? null,
		taskTitle: s.taskTitle ?? null,
		trackingNumber: s.trackingNumber ?? null,
		requestedBy: s.requestedBy ? { _id: s.requestedBy._id, username: s.requestedBy.username } : null,
		forUser: s.forUser?._id ? { _id: s.forUser._id, username: s.forUser.username } : null,
		workArea: s.workArea ?? 'none',
		status: s.status,
		runnerId: s.runnerId ?? null,
		sessionName: s.sessionName ?? null,
		remoteUrl: s.remoteUrl ?? null,
		branch: s.branch ?? null,
		worktreePath: s.worktreePath ?? null,
		requestedAt: iso(s.requestedAt),
		claimedAt: iso(s.claimedAt),
		startedAt: iso(s.startedAt),
		endedAt: iso(s.endedAt),
		expiresAt: iso(s.expiresAt),
		lastReportAt: iso(s.lastReportAt),
		lastNote: s.lastNote ?? null,
		stopRequested: Boolean(s.stopRequested),
		stopRequestedBy: personOf(s.stopRequestedBy),
		stopRequestedAt: iso(s.stopRequestedAt),
		handoffAppliedAt: iso(s.handoffAppliedAt),
		error: s.error ?? null,
		briefError: s.briefError ?? null,
		receipt: s.receipt
			? {
					summary: s.receipt.summary ?? null,
					endedReason: s.receipt.endedReason ?? null,
					commits: s.receipt.commits ?? [],
					filesChanged: s.receipt.filesChanged ?? null
				}
			: null
	};
	if (opts.withStartPackage) out.startPackage = s.startPackage ?? null;
	return out;
}
export type SessionView = ReturnType<typeof mapSession>;

// ---------------------------------------------------------------------------
// Off switch
// ---------------------------------------------------------------------------

export async function getSpawnEnabled(): Promise<boolean> {
	await connectDB();
	const doc = (await HubSetting.findById('hub').lean()) as any;
	return doc?.spawnEnabled === true; // absent → off
}

/** R20. Switching off cancels every waiting request; it does not stop running sessions. */
export async function setSpawnEnabled(
	spawnEnabled: boolean,
	actor: HubActor
): Promise<{ spawnEnabled: boolean; updatedBy: string; updatedAt: string; cancelled: number }> {
	await connectDB();
	const updatedAt = new Date();
	await HubSetting.updateOne({ _id: 'hub' }, { $set: { spawnEnabled, updatedBy: actor.username, updatedAt } }, { upsert: true });
	let cancelled = 0;
	if (!spawnEnabled) {
		const waiting = (await AgentSession.find({ status: 'requested' }).select('_id').lean()) as any[];
		for (const w of waiting) {
			const res = await AgentSession.updateOne(
				{ _id: w._id, status: 'requested' },
				{ $set: { status: 'cancelled', error: 'agent sessions were switched off', endedAt: updatedAt } }
			);
			if (res.modifiedCount) {
				cancelled++;
				await audit(String(w._id), actor.username, 'SESSION_STATUS', { from: 'requested', to: 'cancelled', why: 'off switch' });
			}
		}
	}
	await audit('hub', actor.username, 'HUB_SETTING', { spawnEnabled, cancelled }, 'hub_settings');
	return { spawnEnabled, updatedBy: actor.username, updatedAt: updatedAt.toISOString(), cancelled };
}

// ---------------------------------------------------------------------------
// Lazy checks (R21–R24): no cron; run on reads and on every runner call
// ---------------------------------------------------------------------------

export async function sweepLazy(now: Date = new Date()): Promise<number> {
	await connectDB();
	const silentCut = new Date(now.getTime() - RUNNER_SILENT_MS);
	const rules: { filter: Record<string, unknown>; set: Record<string, unknown>; to: string; why: string }[] = [
		{
			// R21
			filter: {
				status: { $in: RUNNER_HELD_STATUSES },
				$or: [{ lastReportAt: { $lt: silentCut } }, { lastReportAt: null, claimedAt: { $lt: silentCut } }]
			},
			set: { status: 'failed', error: RUNNER_SILENT_ERROR, endedAt: now },
			to: 'failed',
			why: RUNNER_SILENT_ERROR
		},
		{
			// R22
			filter: { status: 'requested', requestedAt: { $lt: new Date(now.getTime() - UNCLAIMED_MS) } },
			set: { status: 'cancelled', error: UNCLAIMED_ERROR, endedAt: now },
			to: 'cancelled',
			why: UNCLAIMED_ERROR
		},
		{
			// R23: the runner should have ended it at 24 h
			filter: { status: 'running', expiresAt: { $lt: new Date(now.getTime() - EXPIRY_GRACE_MS) } },
			set: { status: 'expired', endedAt: now, receipt: { summary: '', endedReason: 'expired_24h', commits: [], filesChanged: 0 } },
			to: 'expired',
			why: 'past 24 h'
		}
	];
	let changed = 0;
	for (const rule of rules) {
		const rows = (await AgentSession.find(rule.filter).select('_id status trackingNumber taskTitle requestedBy').lean()) as any[];
		for (const row of rows) {
			const res = await AgentSession.updateOne({ ...rule.filter, _id: row._id, status: row.status }, { $set: rule.set });
			if (!res.modifiedCount) continue;
			changed++;
			await audit(String(row._id), 'system', 'SESSION_STATUS', { from: row.status, to: rule.to, why: rule.why }); // R24
			// PRD 19 R15: the runner went silent or the session ran out: the requester is told it is over.
			if (rule.to === 'failed' || rule.to === 'expired') await notifySessionEvent(row, { type: 'ended' });
		}
	}
	return changed;
}
/** Older name. */
export const sweepSilent = sweepLazy;

// ---------------------------------------------------------------------------
// User side
// ---------------------------------------------------------------------------

async function liveSessionOf(taskId: string): Promise<any | null> {
	return (await AgentSession.findOne({ taskId, status: { $in: LIVE_STATUSES } })
		.sort({ requestedAt: 1, _id: 1 })
		.select('-startPackage')
		.lean()) as any;
}

const alreadyLive = (live: any) =>
	new HubError(409, `This item already has a session: ${live.sessionName ?? live._id}.`, { session: mapSession(live) });

/** Create a session request for a list item (R6–R10). The caller has already checked permission and password. */
export async function requestSession(taskId: string, actor: HubActor, opts: { workArea?: string | null } = {}): Promise<SessionView> {
	await connectDB();
	if (!(await getSpawnEnabled())) throw new HubError(409, 'Agent sessions are switched off.', { code: 'spawn_off' });
	const task = (await KanbanTask.findById(taskId).lean()) as any;
	if (!task || task.archived === true) throw new HubError(404, 'Item not found.');
	if (['done', 'dropped'].includes(deriveListStatus(task))) throw new HubError(409, 'This item is closed.');
	// PRD 14 A2 / D4: an item that is not specified well enough may sit on a list, but is never handed to an agent.
	const standard = checkTask(task);
	if (!standard.ok) throw new HubError(409, spawnRefusal(task.title, standard.missing), { code: 'needs_detail', missing: standard.missing });

	await sweepLazy();
	const live = await liveSessionOf(String(task._id));
	if (live) throw alreadyLive(live);

	const _id = generateId();
	const now = new Date();
	const forUser = task.assignee?._id ? { _id: String(task.assignee._id), username: task.assignee.username } : null;
	const sessionName = buildSessionName({
		username: actor.username,
		trackingNumber: task.trackingNumber,
		taskId: String(task._id),
		title: task.title ?? ''
	});

	// Linked items: title and status only, never their body (PRD 09 § 5.1).
	const linkIds = (Array.isArray(task.links) ? task.links : []).map((l: any) => String(l.taskId)).filter(Boolean);
	const linked = linkIds.length
		? ((await KanbanTask.find({ _id: { $in: linkIds } }).select('title trackingNumber listStatus status assignee').lean()) as any[])
		: [];
	const byId = new Map(linked.map((t) => [String(t._id), t]));
	const links = (Array.isArray(task.links) ? task.links : []).map((l: any) => {
		const t = byId.get(String(l.taskId));
		return { type: l.type, trackingNumber: t?.trackingNumber ?? null, title: t?.title ?? null, listStatus: t ? deriveListStatus(t) : null };
	});

	// PRD 09 R22: the latest closed session on this task that left a note.
	const prev = (await AgentSession.findOne({
		taskId: String(task._id),
		status: { $in: CLOSED_WITH_RECEIPT },
		'receipt.summary': { $nin: [null, '', NO_HANDOFF] }
	})
		.sort({ endedAt: -1 })
		.select('sessionName requestedBy endedAt receipt')
		.lean()) as any;
	const previous = prev
		? {
				at: prev.endedAt ?? null,
				sessionName: prev.sessionName ?? '',
				requestedBy: prev.requestedBy?.username ?? '',
				endedReason: prev.receipt?.endedReason ?? '',
				text: prev.receipt?.summary ?? ''
			}
		: null;

	const workArea = opts.workArea || task.workArea || 'none';
	// PRD 16 R15: the team brief is read now and frozen with the package. If it cannot be built the
	// session still starts, with `brief: null` and the reason on the row.
	let brief: TeamBrief | null = null;
	let briefError: string | null = null;
	try {
		brief = await buildTeamBrief(String(task._id), now, { workArea });
	} catch (e) {
		briefError = briefErrorText(e);
		console.warn('[hub] team brief failed:', briefError);
	}
	const startPackage = buildStartPackage({ ...task, links, workArea }, { username: actor.username }, previous, { id: _id, name: sessionName }, brief);

	try {
		await AgentSession.create({
			_id,
			taskId: String(task._id),
			taskTitle: task.title ?? '',
			trackingNumber: task.trackingNumber ?? null,
			requestedBy: { _id: actor._id, username: actor.username },
			forUser,
			workArea: startPackage.workArea,
			status: 'requested',
			sessionName,
			startPackage,
			briefError,
			requestedAt: now
		});
	} catch (e: any) {
		// R7: the partial unique index (one live session per task) settles a double click.
		if (e?.code === 11000) {
			const winner = await liveSessionOf(String(task._id));
			if (winner) throw alreadyLive(winner);
		}
		throw e;
	}

	// Without the index (not yet created on this database) the older request keeps the item.
	const first = await liveSessionOf(String(task._id));
	if (first && String(first._id) !== _id) {
		await AgentSession.deleteOne({ _id, status: 'requested' });
		throw alreadyLive(first);
	}

	// R8, R9: an activity entry and an audit row; the item's status and assignee are not touched.
	await KanbanTask.updateOne(
		{ _id: task._id },
		{ $push: { activityLog: { _id: generateId(), action: 'hub.spawn', details: { sessionId: _id, sessionName }, createdAt: now, createdBy: actor.username } } }
	).catch(() => {});
	await audit(_id, actor.username, 'SPAWN_REQUEST', { taskId: String(task._id), sessionName, forUser: forUser?.username ?? null });

	return mapSession(await AgentSession.findById(_id).lean());
}

/** The `taskId` a review session is stored under: no task, one live session per draft (the same unique index). */
export const reviewTaskKey = (draftId: string) => `review:${draftId}`;

/**
 * Hub PRD 30 R19: a session request for a morning draft, not tied to a task. One live session
 * per draft: a second request returns the live one (`existing: true`). The start package comes
 * from the caller (synthesis/review-session.ts) and is frozen here like any other. The caller
 * has checked that a signed-in reviewer with the second sign-in step is asking.
 */
export async function requestReviewSession(
	draft: { id: string; day: string },
	actor: HubActor,
	buildPackage: (session: { id: string; name: string }) => Promise<Record<string, unknown>>
): Promise<{ session: SessionView; existing: boolean }> {
	await connectDB();
	if (!(await getSpawnEnabled())) throw new HubError(409, 'Agent sessions are switched off.', { code: 'spawn_off' });
	await sweepLazy();
	const taskId = reviewTaskKey(draft.id);
	const live = await liveSessionOf(taskId);
	if (live) return { session: mapSession(live), existing: true };

	const _id = generateId();
	const now = new Date();
	const sessionName = buildSessionName({ username: actor.username, trackingNumber: 'review', taskId, title: draft.day });
	const startPackage = await buildPackage({ id: _id, name: sessionName });
	try {
		await AgentSession.create({
			_id,
			taskId,
			kind: 'review',
			draftId: draft.id,
			taskTitle: `Morning Review ${draft.day}`,
			trackingNumber: null,
			requestedBy: { _id: actor._id, username: actor.username },
			forUser: null,
			workArea: 'review',
			status: 'requested',
			sessionName,
			startPackage,
			requestedAt: now
		});
	} catch (e: any) {
		// The partial unique index settles a double press.
		if (e?.code === 11000) {
			const winner = await liveSessionOf(taskId);
			if (winner) return { session: mapSession(winner), existing: true };
		}
		throw e;
	}
	// Without the index the older request keeps the draft.
	const first = await liveSessionOf(taskId);
	if (first && String(first._id) !== _id) {
		await AgentSession.deleteOne({ _id, status: 'requested' });
		return { session: mapSession(first), existing: true };
	}
	await audit(_id, actor.username, 'SPAWN_REQUEST', { kind: 'review', draftId: draft.id, sessionName });
	return { session: mapSession(await AgentSession.findById(_id).select('-startPackage').lean()), existing: false };
}

/** A session row without its start package, after the lazy checks; null when there is none. */
export async function sessionRow(sessionId: string): Promise<any | null> {
	await connectDB();
	await sweepLazy();
	return (await AgentSession.findById(sessionId).select('-startPackage').lean()) as any;
}

/** R19. */
export async function stopSession(sessionId: string, user: HubActor, admin: boolean): Promise<SessionView> {
	await connectDB();
	const s = (await AgentSession.findById(sessionId).select('-startPackage').lean()) as any;
	if (!s) throw new HubError(404, 'Session not found.');
	if (!canStop(s, user, admin)) throw new HubError(403, 'Only the requester, the assignee or an admin can stop this session.');
	if (isFinal(s.status)) throw new HubError(409, 'Session already ended.', { session: mapSession(s) });

	const now = new Date();
	const who = { stopRequested: true, stopRequestedBy: { _id: user._id, username: user.username }, stopRequestedAt: now };
	// Not picked up yet: nothing is running, so it is cancelled on the spot.
	const cancelled = await AgentSession.findOneAndUpdate(
		{ _id: sessionId, status: 'requested' },
		{ $set: { ...who, status: 'cancelled', endedAt: now } },
		{ returnDocument: 'after' }
	)
		.select('-startPackage')
		.lean();
	const updated =
		cancelled ??
		(await AgentSession.findOneAndUpdate({ _id: sessionId, status: { $in: RUNNER_HELD_STATUSES } }, { $set: who }, { returnDocument: 'after' })
			.select('-startPackage')
			.lean());
	if (!updated) throw new HubError(409, 'Session already ended.');
	await audit(sessionId, user.username, 'SESSION_STOP_REQUEST', { cancelled: Boolean(cancelled) });
	return mapSession(updated);
}

export async function listSessions(
	opts: { active?: boolean; taskId?: string | null; limit?: number; before?: Date | null } = {}
): Promise<SessionView[]> {
	await connectDB();
	await sweepLazy();
	const q: Record<string, unknown> = {};
	if (opts.taskId) q.taskId = opts.taskId;
	if (opts.active) q.status = { $in: LIVE_STATUSES };
	if (opts.before && !Number.isNaN(opts.before.getTime())) q.requestedAt = { $lt: opts.before };
	const rows = await AgentSession.find(q)
		.select('-startPackage')
		.sort({ requestedAt: -1 })
		.limit(Math.min(Math.max(opts.limit ?? 50, 1), 500))
		.lean();
	return rows.map((r: any) => mapSession(r));
}

/** One session with its frozen start package (GET /api/hub/sessions/[id]). */
export async function getSession(sessionId: string): Promise<SessionView | null> {
	await connectDB();
	await sweepLazy();
	const s = await AgentSession.findById(sessionId).lean();
	return s ? mapSession(s, { withStartPackage: true }) : null;
}

/** For the List package: the live session of each task, as `ListItem.activeSession` (§ 5.3). */
export async function activeSessionsFor(
	taskIds: string[]
): Promise<Map<string, { id: string; status: string; sessionName: string | null }>> {
	const out = new Map<string, { id: string; status: string; sessionName: string | null }>();
	if (taskIds.length === 0) return out;
	await connectDB();
	const rows = await AgentSession.find({ taskId: { $in: taskIds }, status: { $in: LIVE_STATUSES } })
		.select('taskId status sessionName')
		.lean();
	for (const r of rows as any[]) out.set(r.taskId, { id: String(r._id), status: r.status, sessionName: r.sessionName ?? null });
	return out;
}
/** Older name. */
export const activeSessionsForTasks = activeSessionsFor;

/** Fill `activeSession` on list items in place (one query for the whole list). */
export async function attachActiveSessions<T extends { id: string; activeSession: unknown }>(items: T[]): Promise<T[]> {
	const map = await activeSessionsFor(items.map((i) => i.id));
	for (const item of items) item.activeSession = map.get(item.id) ?? null;
	return items;
}

// ---------------------------------------------------------------------------
// Runner side
// ---------------------------------------------------------------------------

/**
 * R13: atomic `requested → claimed`, oldest request first. `null` when there is nothing to do.
 * `forUsername` (PRD 08, per-person runners): claim only sessions that person requested.
 */
export async function claimSession(runnerId: string, capacity: number, forUsername?: string | null): Promise<SessionView | null> {
	await connectDB();
	await sweepLazy();
	if (!Number.isFinite(capacity) || capacity < 1) return null;
	if (!(await getSpawnEnabled())) return null;
	const now = new Date();
	const filter: Record<string, unknown> = { status: 'requested' };
	if (forUsername) filter['requestedBy.username'] = forUsername;
	const claimed = (await AgentSession.findOneAndUpdate(
		filter,
		{ $set: { status: 'claimed', runnerId, claimedAt: now, lastReportAt: now } },
		{ sort: { requestedAt: 1, _id: 1 }, returnDocument: 'after' }
	).lean()) as any;
	if (!claimed) return null;
	await audit(String(claimed._id), `runner:${runnerId}`, 'SESSION_CLAIM', { runnerId });
	return mapSession(claimed, { withStartPackage: true });
}

export type RunnerReport = {
	sessionId: string;
	status: string;
	sessionName?: string;
	remoteUrl?: string;
	branch?: string;
	worktreePath?: string;
	note?: string;
	error?: string;
	receipt?: { summary?: string; endedReason?: string; commits?: string[]; filesChanged?: number };
};

export type ReportResult = { ok: boolean; stop: boolean; status?: string; error?: string; httpStatus: number };

function cleanReceipt(r: RunnerReport['receipt'], fallbackReason: string) {
	if (!r || typeof r !== 'object') return null;
	const reason = typeof r.endedReason === 'string' && (ENDED_REASONS as readonly string[]).includes(r.endedReason) ? r.endedReason : fallbackReason;
	return {
		summary: clip(r.summary, 4000) ?? '',
		endedReason: reason,
		commits: Array.isArray(r.commits) ? r.commits.filter((c) => typeof c === 'string').slice(0, 50).map((c) => c.slice(0, 300)) : [],
		filesChanged: Number.isFinite(r.filesChanged) ? Math.max(0, Math.round(Number(r.filesChanged))) : 0
	};
}

const TRUST_NOTE = /^waiting: .*trust prompt/i;
const SIGN_IN_ERROR = /not signed in/i;

/**
 * PRD 19 R15: what a runner report means for the requester's phone, or null. Pure.
 * A session that ends, expires or fails after it started is "ended". One that fails before it
 * ever ran needs a person: "sign_in" when the runner says Claude is not signed in, else
 * "failed_start". A session still starting whose note turns to the trust prompt (the runner never
 * answers it) is "trust_prompt", once: not again while the note stays the same.
 */
export function sessionEventFor(
	before: { status?: string; startedAt?: unknown; lastNote?: string | null },
	report: { changed: boolean; status: string; startedAt?: unknown; error?: string | null; note?: string | null }
): SessionEvent | null {
	if (report.changed && isFinal(report.status)) {
		if (report.status === 'cancelled') return null; // a person stopped it
		if (report.status === 'failed' && !before.startedAt && !report.startedAt) return { type: 'stuck', reason: SIGN_IN_ERROR.test(report.error ?? '') ? 'sign_in' : 'failed_start' };
		return { type: 'ended' };
	}
	if (report.note && TRUST_NOTE.test(report.note) && !TRUST_NOTE.test(before.lastNote ?? '')) return { type: 'stuck', reason: 'trust_prompt' };
	return null;
}

/** R14–R17. */
export async function reportSession(runnerId: string, body: RunnerReport, now: Date = new Date()): Promise<ReportResult> {
	await connectDB();
	await sweepLazy(now);
	const s = (await AgentSession.findById(String(body.sessionId ?? '')).select('-startPackage').lean()) as any;
	if (!s) return { ok: false, stop: true, error: 'Session not found.', httpStatus: 404 };
	if (s.runnerId !== runnerId) return { ok: false, stop: true, status: s.status, error: 'Not your session.', httpStatus: 409 };

	// R16 and § 6.3: BIMS (or an earlier report) already closed it. The runner is told to stop;
	// a receipt it still sends is kept if none with a note is stored, and the handoff is applied once.
	if (isFinal(s.status)) {
		const late = cleanReceipt(body.receipt, s.receipt?.endedReason ?? 'crashed');
		if (late && !String(s.receipt?.summary ?? '').trim() && s.status !== 'cancelled') {
			await AgentSession.updateOne({ _id: s._id, status: s.status }, { $set: { receipt: late } });
		}
		if (CLOSED_WITH_RECEIPT.includes(s.status) && (late || s.status !== 'failed' || body.status === 'failed' || body.status === 'ended')) {
			await applyHandoff(String(s._id));
		}
		return { ok: true, stop: true, status: s.status, httpStatus: 200 };
	}

	const verdict = checkRunnerMove(s.status, body.status);
	if (!verdict.ok) return { ok: false, stop: true, status: s.status, error: `Illegal move ${s.status} → ${body.status}.`, httpStatus: 409 };

	const set: Record<string, unknown> = { lastReportAt: now };
	for (const key of ['sessionName', 'remoteUrl', 'branch', 'worktreePath'] as const) {
		const v = clip(body[key], 500);
		if (v) set[key] = v;
	}
	const note = clip(body.note, 500);
	if (note) set.lastNote = note;

	let status: string = body.status;
	let receipt: ReturnType<typeof cleanReceipt> = null;
	if (verdict.change) {
		if (status === 'running' && !s.startedAt) {
			set.startedAt = now;
			set.expiresAt = expiryFor(now);
		}
		if (status === 'ended') {
			status = finalStatusForEnd(s, now);
			receipt = cleanReceipt(body.receipt, s.stopRequested ? 'stopped' : status === 'expired' ? 'expired_24h' : 'finished');
		}
		if (status === 'failed') {
			set.error = clip(body.error, 500) ?? 'failed';
			receipt = cleanReceipt(body.receipt, 'crashed');
		}
		if (isFinal(status)) {
			set.endedAt = now;
			if (receipt) set.receipt = receipt;
		}
		set.status = status;
	}

	// Guarded on the status we read: two reports racing cannot both make the move.
	const updated = (await AgentSession.findOneAndUpdate({ _id: s._id, status: s.status }, { $set: set }, { returnDocument: 'after' })
		.select('-startPackage')
		.lean()) as any;
	if (!updated) return { ok: false, stop: true, error: 'Session changed while reporting; send the report again.', httpStatus: 409 };

	if (verdict.change) {
		const by = `runner:${runnerId}`;
		if (isFinal(status)) {
			// R17: the session is over. Audit, an activity entry on the task, then the handoff (PRD 09 R15).
			await audit(String(s._id), by, 'SESSION_END', { from: s.status, to: status, endedReason: receipt?.endedReason ?? null, error: set.error ?? null });
			await KanbanTask.updateOne(
				{ _id: s.taskId },
				{
					$push: {
						activityLog: {
							_id: generateId(),
							action: 'hub.session_end',
							details: { sessionId: String(s._id), sessionName: updated.sessionName ?? null, status, endedReason: receipt?.endedReason ?? null },
							createdAt: now,
							createdBy: 'system'
						}
					}
				}
			).catch(() => {});
			await applyHandoff(String(s._id));
			// PRD 13 R37: a finished session puts a review item on the reviewer's list (once per session).
			// A morning-review session (hub PRD 30) leaves no work to check: its list waits on the Review screen.
			if (updated.kind !== 'review') await import('$lib/server/list/review').then((m) => m.createReviewItem(updated)).catch((e: unknown) => console.warn('[hub] review item failed:', e instanceof Error ? e.message : e));
		} else {
			await audit(String(s._id), by, 'SESSION_STATUS', { from: s.status, to: status });
		}
	}
	// PRD 19 R15: one notification when the session ends or first needs a person. Never throws.
	const event = sessionEventFor(s, { changed: verdict.change, status, startedAt: updated.startedAt ?? null, error: (set.error as string) ?? null, note });
	if (event) await notifySessionEvent(updated, event);
	return { ok: true, stop: shouldStop(updated, now), status: updated.status, httpStatus: 200 };
}

/** R18: sessions this runner should have alive (for reconciling after a restart). */
export async function runnerActiveSessions(runnerId: string): Promise<SessionView[]> {
	await connectDB();
	await sweepLazy();
	const rows = await AgentSession.find({ runnerId, status: { $in: RUNNER_HELD_STATUSES } })
		.sort({ claimedAt: 1 })
		.lean();
	const now = new Date();
	return rows.map((r: any) => ({ ...mapSession(r, { withStartPackage: true }), stop: shouldStop(r, now) }));
}

export { isLive };

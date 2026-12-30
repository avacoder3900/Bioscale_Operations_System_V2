/**
 * Session notes (hub PRD 17): progress lines, a question to another running session, and the
 * answer. The only writer of `hub_session_notes`. Notes are append-only: nothing here edits or
 * deletes one; only the delivery stamps are set later. Callers are the runner routes
 * (`/api/hub/runner/notes…`, runner key) and two read-only page loads.
 */
import { scanText } from '../../../../scripts/scan-secrets';
import { sanitizeText } from './start-package.js';
import { buildTrail, loadTaskNotes, relationBetween, type TrailEntry } from './team-brief.js';

/** `start` (Amendment 1, R-A1): the one line a session writes before it changes anything. */
export const NOTE_KINDS = ['progress', 'question', 'answer', 'start'] as const;
/** Amendment 1, R-A2: a session that has run this long with no `start` note is shown as "No Start Note". */
export const NO_START_NOTE_AFTER_MS = 10 * 60_000;
/** R-A2, pure: running, started at least 10 minutes ago, and no `start` note. */
export function lacksStartNote(s: { status?: string | null; startedAt?: Date | string | null }, hasStart: boolean, now: Date = new Date()): boolean {
	if (hasStart || s?.status !== 'running' || !s.startedAt) return false;
	const started = new Date(s.startedAt).getTime();
	return Number.isFinite(started) && now.getTime() - started >= NO_START_NOTE_AFTER_MS;
}
export type NoteKind = (typeof NOTE_KINDS)[number];
export const NOTE_MAX = 1500;
/** PRD 17 R12. */
export const QUESTIONS_PER_SESSION = 5;

export type NoteErrorCode =
	| 'BAD_REQUEST'
	| 'SECRET_SUSPECTED'
	| 'NOT_FOUND'
	| 'NOT_YOURS'
	| 'NOT_RUNNING'
	| 'TARGET_NOT_FOUND'
	| 'NOT_RELATED'
	| 'QUESTION_LIMIT'
	| 'QUESTION_OPEN'
	| 'ALREADY_ANSWERED';

export class NoteError extends Error {
	constructor(
		public readonly status: number,
		public readonly code: NoteErrorCode,
		message: string
	) {
		super(message);
	}
}

const NAME = /^[A-Za-z0-9._-]{1,80}$/;
const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** PRD 17 R3: the patterns of scripts/scan-secrets, plus the bare token shapes the runner hides. */
export function secretSuspected(text: string): boolean {
	if (scanText('note', text).length > 0) return true;
	// A note is prose, so a name and its value may sit mid-line ("set X_KEY=…"), which the file scan does not look for.
	for (const m of text.matchAll(/[A-Za-z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD)[A-Za-z0-9_]*\s*[=:]\s*["'`]?([A-Za-z0-9_\-+/=.]{16,})/gi)) {
		if (/[A-Za-z]/.test(m[1]) && /[0-9]/.test(m[1]) && new Set(m[1]).size >= 8) return true;
	}
	return /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/.test(text) || /\bsk-[A-Za-z0-9_-]{16,}/.test(text) || /mongodb(?:\+srv)?:\/\/[^\s:/@]+:[^\s@]+@/i.test(text);
}

export type CleanNote = { sessionId: string; kind: NoteKind; text: string; toSessionName: string | null; inReplyTo: string | null };

/** Pure: checks the body and cleans the text. Throws NoteError. */
export function validateNote(body: unknown): CleanNote {
	const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
	const bad = (message: string) => new NoteError(400, 'BAD_REQUEST', message);
	if (typeof b.sessionId !== 'string' || !ID.test(b.sessionId)) throw bad('sessionId is required');
	if (typeof b.kind !== 'string' || !(NOTE_KINDS as readonly string[]).includes(b.kind)) throw bad(`kind must be one of ${NOTE_KINDS.join(', ')}`);
	if (typeof b.text !== 'string' || !b.text.trim()) throw bad('text is required');
	const kind = b.kind as NoteKind;
	const text = sanitizeText(b.text.trim(), NOTE_MAX);
	if (secretSuspected(text)) throw new NoteError(422, 'SECRET_SUSPECTED', 'The note looks like it holds a key or password. It was not saved.');
	let toSessionName: string | null = null;
	let inReplyTo: string | null = null;
	if (kind === 'question') {
		if (typeof b.toSessionName !== 'string' || !NAME.test(b.toSessionName)) throw bad('a question needs toSessionName');
		toSessionName = b.toSessionName;
	}
	if (kind === 'answer') {
		if (typeof b.inReplyTo !== 'string' || !ID.test(b.inReplyTo)) throw bad('an answer needs inReplyTo');
		inReplyTo = b.inReplyTo;
	}
	return { sessionId: b.sessionId, kind, text, toSessionName, inReplyTo };
}

const iso = (d: unknown): string | null => (d ? new Date(d as string).toISOString() : null);

export function mapNote(n: any) {
	return {
		id: String(n._id),
		sessionId: n.sessionId ?? null,
		sessionName: n.sessionName ?? null,
		taskId: n.taskId ?? null,
		kind: n.kind as NoteKind,
		text: String(n.text ?? ''),
		toSessionId: n.toSessionId ?? null,
		toSessionName: n.toSessionName ?? null,
		inReplyTo: n.inReplyTo ?? null,
		deliveredAt: iso(n.deliveredAt),
		undeliverableAt: iso(n.undeliverableAt),
		answeredAt: iso(n.answeredAt),
		createdAt: iso(n.createdAt)
	};
}
export type NoteView = ReturnType<typeof mapNote>;

const db = () => import('$lib/server/db');

async function ownRunningSession(runnerId: string, sessionId: string): Promise<any> {
	const { connectDB, AgentSession } = await db();
	await connectDB();
	const s = (await AgentSession.findById(sessionId).select('-startPackage').lean()) as any;
	if (!s) throw new NoteError(404, 'NOT_FOUND', 'Session not found.');
	if (s.runnerId !== runnerId) throw new NoteError(409, 'NOT_YOURS', 'Not your session.');
	if (s.status !== 'running') throw new NoteError(409, 'NOT_RUNNING', 'The session is not running.');
	return s;
}

/** POST /api/hub/runner/notes (R13). */
export async function postNote(runnerId: string, body: unknown, now: Date = new Date()): Promise<NoteView> {
	const clean = validateNote(body);
	const s = await ownRunningSession(runnerId, clean.sessionId);
	const { AgentSession, HubSessionNote, KanbanTask, generateId } = await db();
	const doc: Record<string, unknown> = {
		_id: generateId(),
		sessionId: String(s._id),
		sessionName: s.sessionName ?? null,
		taskId: String(s.taskId),
		kind: clean.kind,
		text: clean.text,
		createdAt: now
	};

	if (clean.kind === 'question') {
		const target = (await AgentSession.findOne({ status: 'running', sessionName: clean.toSessionName, _id: { $ne: s._id } })
			.select('taskId sessionName workArea')
			.lean()) as any;
		if (!target) throw new NoteError(404, 'TARGET_NOT_FOUND', `No running session is named ${clean.toSessionName}.`);
		const fields = 'links sourceRef parentTaskId';
		const [mine, theirs] = (await Promise.all([
			KanbanTask.findById(s.taskId).select(fields).lean(),
			KanbanTask.findById(target.taskId).select(fields).lean()
		])) as any[];
		const why = relationBetween(
			{ ...(mine ?? { _id: s.taskId }), workArea: s.workArea ?? 'none' },
			{ ...(theirs ?? { _id: target.taskId }), workArea: target.workArea ?? 'none' }
		);
		if (!why) throw new NoteError(409, 'NOT_RELATED', `Session ${clean.toSessionName} is not doing related work.`);
		// R12: five questions a session, one open question per target.
		const asked = await HubSessionNote.countDocuments({ sessionId: String(s._id), kind: 'question' });
		if (asked >= QUESTIONS_PER_SESSION) throw new NoteError(429, 'QUESTION_LIMIT', `A session may ask ${QUESTIONS_PER_SESSION} questions.`);
		const open = await HubSessionNote.exists({ sessionId: String(s._id), kind: 'question', toSessionId: String(target._id), answeredAt: null, undeliverableAt: null });
		if (open) throw new NoteError(409, 'QUESTION_OPEN', `A question to ${clean.toSessionName} is still open.`);
		Object.assign(doc, { toSessionId: String(target._id), toSessionName: target.sessionName ?? null, toTaskId: String(target.taskId) });
	}

	if (clean.kind === 'answer') {
		const q = (await HubSessionNote.findById(clean.inReplyTo).lean()) as any;
		if (!q || q.kind !== 'question' || q.toSessionId !== String(s._id)) throw new NoteError(404, 'NOT_FOUND', 'No question with that id was put to this session.');
		// Taking the stamp is the guard: two answers racing cannot both be stored.
		const took = await HubSessionNote.updateOne({ _id: q._id, answeredAt: null }, { $set: { answeredAt: now } });
		if (!took.modifiedCount) throw new NoteError(409, 'ALREADY_ANSWERED', 'That question already has an answer.');
		Object.assign(doc, { toSessionId: q.sessionId, toSessionName: q.sessionName ?? null, toTaskId: q.taskId, inReplyTo: String(q._id) });
	}

	const created = await HubSessionNote.create(doc);
	return mapNote(created.toObject());
}

export type InboxNote = {
	id: string;
	kind: NoteKind;
	text: string;
	fromSessionName: string | null;
	fromTask: { trackingNumber: string | null; title: string | null };
	inReplyTo: string | null;
	createdAt: string | null;
};

/** GET /api/hub/runner/notes/inbox (R14): notes put to this session and not yet written to its INBOX. */
export async function inboxFor(runnerId: string, sessionId: string): Promise<InboxNote[]> {
	if (!ID.test(String(sessionId ?? ''))) throw new NoteError(400, 'BAD_REQUEST', 'sessionId is required');
	const { connectDB, AgentSession, HubSessionNote, KanbanTask } = await db();
	await connectDB();
	const s = (await AgentSession.findById(sessionId).select('runnerId').lean()) as any;
	if (!s) throw new NoteError(404, 'NOT_FOUND', 'Session not found.');
	if (s.runnerId !== runnerId) throw new NoteError(409, 'NOT_YOURS', 'Not your session.');
	const notes = (await HubSessionNote.find({ toSessionId: String(sessionId), deliveredAt: null }).sort({ createdAt: 1, _id: 1 }).limit(50).lean()) as any[];
	if (!notes.length) return [];
	const tasks = (await KanbanTask.find({ _id: { $in: [...new Set(notes.map((n) => String(n.taskId)))] } }).select('trackingNumber title').lean()) as any[];
	const byId = new Map(tasks.map((t) => [String(t._id), t]));
	return notes.map((n) => {
		const t = byId.get(String(n.taskId));
		return {
			id: String(n._id),
			kind: n.kind,
			text: String(n.text ?? ''),
			fromSessionName: n.sessionName ?? null,
			fromTask: { trackingNumber: t?.trackingNumber ?? null, title: t?.title ? sanitizeText(t.title, 300) : null },
			inReplyTo: n.inReplyTo ?? null,
			createdAt: iso(n.createdAt)
		};
	});
}

/** POST /api/hub/runner/notes/<id>/delivered (R14). `undeliverable`: the runner could not tell the session (R10). */
export async function markDelivered(runnerId: string, noteId: string, opts: { undeliverable?: boolean } = {}, now: Date = new Date()): Promise<NoteView> {
	if (!ID.test(String(noteId ?? ''))) throw new NoteError(400, 'BAD_REQUEST', 'note id is required');
	const { connectDB, AgentSession, HubSessionNote } = await db();
	await connectDB();
	const n = (await HubSessionNote.findById(noteId).lean()) as any;
	if (!n || !n.toSessionId) throw new NoteError(404, 'NOT_FOUND', 'Note not found.');
	const s = (await AgentSession.findById(n.toSessionId).select('runnerId').lean()) as any;
	if (!s || s.runnerId !== runnerId) throw new NoteError(409, 'NOT_YOURS', 'Not your session.');
	if (!n.deliveredAt) await HubSessionNote.updateOne({ _id: n._id, deliveredAt: null }, { $set: { deliveredAt: now } });
	if (opts.undeliverable && !n.undeliverableAt) await HubSessionNote.updateOne({ _id: n._id, undeliverableAt: null }, { $set: { undeliverableAt: now } });
	return mapNote(await HubSessionNote.findById(noteId).lean());
}

/** The task page's trail (R15): handoffs and notes together, oldest first, nothing folded. */
export async function taskTrail(taskId: string): Promise<TrailEntry[]> {
	const { connectDB, KanbanTask } = await db();
	await connectDB();
	const task = (await KanbanTask.findById(taskId).select('comments').lean()) as any;
	if (!task) return [];
	return buildTrail(task, await loadTaskNotes(String(taskId)), Number.MAX_SAFE_INTEGER);
}

/** /list/sessions (R15): the newest progress note of each session. */
export const latestProgressNotes = (sessionIds: string[]) => latestNotesOf(sessionIds, 'progress');
/** /list/sessions (Amendment 1): the newest start note of each session. */
export const latestStartNotes = (sessionIds: string[]) => latestNotesOf(sessionIds, 'start');

async function latestNotesOf(sessionIds: string[], kind: NoteKind): Promise<Record<string, { at: string | null; text: string }>> {
	if (!sessionIds.length) return {};
	const { connectDB, HubSessionNote } = await db();
	await connectDB();
	const rows = (await HubSessionNote.aggregate([
		{ $match: { sessionId: { $in: sessionIds }, kind } },
		{ $sort: { createdAt: -1, _id: -1 } },
		{ $group: { _id: '$sessionId', at: { $first: '$createdAt' }, text: { $first: '$text' } } }
	])) as any[];
	return Object.fromEntries(rows.map((r) => [String(r._id), { at: iso(r.at), text: String(r.text ?? '') }]));
}

/**
 * Hub PRD 14 C3: meetings as people see them. "Add a meeting" (a transcript
 * pasted in, for recordings made outside the voice app), Re-run, and what the
 * meeting page shows: plans (drafts and finalized), loose tasks, decisions,
 * open questions and the transcript.
 *
 * A pasted meeting is an ordinary voice_memos record of kind `meeting`
 * (source 'paste'), so it takes the same effect path as one from Voicenotes.
 */
import { connectDB, VoiceMemo, PlanningDocument, KanbanTask, AuditLog, generateId } from '$lib/server/db';
import type { Actor } from '$lib/server/list/service';
import { deriveListStatus } from '$lib/shared/list-status';
import { ageDays } from '$lib/server/plans/logic';
import { planView } from '$lib/server/plans/service';
import { runEffects, VoiceError } from './effects';
import { hasLlmKey, MAX_PROCESSABLE_CHARS } from './llm';
import { countWords } from './parse';

export const MEETING_TITLE_MAX = 160;
const STUCK_MS = 5 * 60_000;
const isDay = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));

/** Title, day and transcript of a pasted meeting, checked. The day is the lab's day (US Central); it is stored as midday. */
export function checkPastedMeeting(input: { title?: unknown; date?: unknown; transcript?: unknown }, today: string): { title: string; recordedAt: Date; transcript: string } {
	const title = typeof input.title === 'string' ? input.title.replace(/\s+/g, ' ').trim() : '';
	const transcript = typeof input.transcript === 'string' ? input.transcript.replace(/\r\n?/g, '\n').trim() : '';
	if (!title) throw new VoiceError('Give the meeting a title.');
	if (title.length > MEETING_TITLE_MAX) throw new VoiceError(`Keep the title under ${MEETING_TITLE_MAX} characters.`);
	if (!transcript) throw new VoiceError('Paste the transcript.');
	if (transcript.length > MAX_PROCESSABLE_CHARS) {
		throw new VoiceError(`That transcript is too long (${transcript.length} characters; the limit is ${MAX_PROCESSABLE_CHARS}). Split it into two meetings.`, 413);
	}
	const date = input.date === undefined || input.date === null || input.date === '' ? today : input.date;
	if (!isDay(date)) throw new VoiceError('Give the date as YYYY-MM-DD.');
	if (date > today) throw new VoiceError('The date cannot be in the future.');
	return { title, recordedAt: new Date(`${date}T18:00:00Z`), transcript };
}

/**
 * Store a pasted transcript as a meeting and queue its effect. The caller runs
 * the effect (runMeetingEffect) so it can decide whether to wait for it.
 */
export async function addPastedMeeting(input: { title?: unknown; date?: unknown; transcript?: unknown }, user: Actor, now: Date = new Date()): Promise<{ memoId: string }> {
	await connectDB();
	const today = now.toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
	const m = checkPastedMeeting(input, today);
	const memoId = generateId();
	await VoiceMemo.create({
		_id: memoId,
		source: 'paste',
		sourceNoteId: `paste-${memoId}`,
		speaker: { _id: user._id, username: user.username },
		initials: null,
		speakerSource: 'key',
		deliveredBy: user.username,
		tags: [],
		kind: 'meeting',
		experimentRef: null,
		matchedBy: 'refiled',
		title: m.title,
		restTitle: m.title,
		transcript: m.transcript,
		wordCount: countWords(m.transcript),
		durationSec: null,
		needsPerson: false,
		createdTaskIds: [],
		tasksCreated: 0,
		effects: { status: 'pending', kind: 'meeting', attempts: 0 },
		parts: { decisions: [], openQuestions: [], looseTasks: [], planIds: [], parsedAt: null },
		staleAfterEffects: false,
		recordedAt: m.recordedAt,
		receivedAt: now,
		lastEventAt: now,
		lastEvent: 'meeting.pasted',
		raw: null
	});
	await AuditLog.create({
		_id: generateId(),
		tableName: 'voice_memos',
		recordId: memoId,
		action: 'INSERT',
		newData: { source: 'paste', kind: 'meeting', title: m.title, speaker: user.username, transcriptLength: m.transcript.length },
		reason: 'Meeting transcript pasted in',
		changedAt: now,
		changedBy: user.username
	});
	return { memoId };
}

/**
 * Re-run a meeting through the parser (PRD 14 C2). Drafts that are still
 * drafts are replaced; finalized plans and loose tasks already proposed stay.
 */
export async function queueMeetingRerun(memoId: string, actor: Actor): Promise<void> {
	await connectDB();
	const memo: any = await VoiceMemo.findById(memoId).select('kind effects').lean();
	if (!memo) throw new VoiceError('Meeting not found', 404);
	if (memo.kind !== 'meeting') throw new VoiceError('That note is not a meeting', 400);
	if (memo.effects?.status === 'running' && Date.now() - new Date(memo.effects?.startedAt ?? 0).getTime() < STUCK_MS) {
		throw new VoiceError('Already running', 409);
	}
	await VoiceMemo.updateOne({ _id: memoId }, { $set: { 'effects.status': 'pending', 'effects.kind': 'meeting', 'effects.attempts': 0, 'effects.error': null, staleAfterEffects: false } });
	await AuditLog.create({
		_id: generateId(),
		tableName: 'voice_memos',
		recordId: memoId,
		action: 'UPDATE',
		newData: { effectsQueued: true },
		reason: 'Meeting re-run',
		changedAt: new Date(),
		changedBy: actor.username
	});
}

/**
 * Run the queued effect. With an LLM key a long meeting takes minutes, so the
 * promise is handed back for the route to finish after the response; without
 * one it is quick and is awaited here.
 */
export async function runMeetingEffect(memoId: string): Promise<{ effect: Awaited<ReturnType<typeof runEffects>> | null; pending: Promise<unknown> | null }> {
	if (!hasLlmKey()) return { effect: await runEffects(memoId), pending: null };
	return { effect: null, pending: runEffects(memoId).catch((e) => console.error('[voice] meeting effect crashed', (e as Error)?.message)) };
}

export type MeetingState = 'working' | 'failed' | 'not_parsed' | 'parsed';

/** What the meeting page says about parsing. */
export function meetingState(memo: { effects?: { status?: string | null } | null; parts?: { parsedAt?: unknown } | null }): MeetingState {
	const s = memo.effects?.status;
	if (s === 'pending' || s === 'running') return 'working';
	if (s === 'failed') return 'failed';
	return memo.parts?.parsedAt ? 'parsed' : 'not_parsed';
}

export async function loadMeeting(memoId: string, now: Date = new Date()) {
	await connectDB();
	const m: any = await VoiceMemo.findById(memoId).select('-raw -revisions').lean();
	if (!m || m.kind !== 'meeting') return null;
	const [plans, tasks]: [any[], any[]] = await Promise.all([
		PlanningDocument.find({ sourceMemoId: String(m._id) }).sort({ createdAt: 1 }).lean(),
		KanbanTask.find({ source: 'voice:meeting', sourceRef: String(m._id) })
			.select('_id trackingNumber title status listStatus assignee archived')
			.sort({ createdAt: 1 })
			.lean()
	]);
	const transcript: string = m.transcript ?? '';
	return {
		meeting: {
			id: String(m._id),
			title: (m.title ?? 'Untitled meeting') as string,
			source: (m.source ?? 'voicenotes') as string,
			speaker: m.needsPerson ? null : ((m.speaker?.username ?? null) as string | null),
			recordedAt: new Date(m.recordedAt).toISOString(),
			wordCount: typeof m.wordCount === 'number' ? m.wordCount : countWords(transcript),
			state: meetingState(m),
			message: (m.effects?.message ?? null) as string | null,
			error: (m.effects?.error ?? null) as string | null,
			parsedAt: m.parts?.parsedAt ? new Date(m.parts.parsedAt).toISOString() : null,
			stale: !!m.staleAfterEffects,
			decisions: (m.parts?.decisions ?? []) as string[],
			openQuestions: (m.parts?.openQuestions ?? []) as string[],
			transcript
		},
		plans: plans.map((p) => {
			const v = planView(p);
			return {
				id: v.id,
				title: v.title,
				status: v.status,
				goal: v.goal,
				steps: v.steps.length,
				gaps: v.gaps.length,
				reviewer: v.reviewer?.username ?? null,
				waitingDays: v.status === 'draft' ? ageDays(v.createdAt, now) : 0,
				finalizedBy: v.finalizedBy
			};
		}),
		looseTasks: tasks.map((t) => ({
			id: String(t._id),
			trackingNumber: (t.trackingNumber ?? null) as string | null,
			title: t.title as string,
			listStatus: deriveListStatus(t),
			assignee: (t.assignee?.username ?? null) as string | null,
			archived: t.archived === true
		}))
	};
}

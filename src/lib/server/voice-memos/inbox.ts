/**
 * Hub PRD 06 §7–8: what /list/voice and /api/list-voice/** show.
 * `raw` (the verbatim webhook body) is never returned from here.
 */
import { connectDB, VoiceMemo, KanbanTask, KanbanMemo } from '$lib/server/db';
import { deriveListStatus } from '$lib/shared/list-status';
import { addDays, labDay } from './checkin';
import { countWords } from './parse';
import { weekOf, WORDS_PER_MINUTE } from './metrics';

export const PREVIEW_CHARS = 160;
const CARD_FIELDS =
	'kind speaker initials needsPerson ambiguousInitials matchedBy title transcript recordedAt receivedAt wordCount durationSec tasksCreated createdTaskIds effects staleAfterEffects sourceDeletedAt revisions.replacedAt';

/** R35: a change nobody decided for a week is shown greyed. It can still be confirmed. */
export const STALE_PENDING_MS = 7 * 86_400_000;

const STATUS_WORDS: Record<string, string> = {
	in_progress: 'Doing',
	waiting: 'Waiting',
	blocked: 'Waiting',
	review: 'Waiting on review',
	done: 'Done',
	dropped: 'Dropped',
	on_list: 'On list (reopened)'
};

/** One readable line for what an operation would do to the item. */
export function describeOp(op: any): string {
	if (!op) return '';
	const parts: string[] = [];
	if (op.status) parts.push(`→ ${STATUS_WORDS[op.status] ?? op.status}${op.blockedReason ? `: ${op.blockedReason}` : ''}`);
	if (op.title) parts.push(`rename to '${op.title}'`);
	if (op.assignee) parts.push(op.assignee === 'holding' ? 'move to holding' : `give to ${op.assignee}`);
	if (op.dueDate) parts.push(`due ${op.dueDate}`);
	if (op.deliverableUpdates?.length) parts.push(`${op.deliverableUpdates.length} step update(s)`);
	if (op.addDeliverables?.length) parts.push(`add ${op.addDeliverables.length} step(s)`);
	if (op.addTags?.length) parts.push(`tag ${op.addTags.join(', ')}`);
	if (op.note && !op.blockedReason) parts.push(op.note);
	else if (op.note && !parts.length) parts.push(op.note);
	return parts.join(' · ');
}

/**
 * The operations of a plan that needed (or still need) a person: everything
 * applyMemo() held back for confirmation (hub PRD 06 R31), with its state.
 */
export function heldOps(km: any, now: Date = new Date()) {
	const results: any[] = Array.isArray(km?.results) ? km.results : [];
	const since = new Date(km?.appliedAt ?? km?.createdAt ?? now).getTime();
	return results
		.map((r, index) => ({ r, index }))
		.filter(({ r }) => r?.op)
		.map(({ r, index }) => ({
			kanbanMemoId: String(km._id),
			index,
			taskId: r.taskId as string,
			title: r.title as string,
			ownerId: (r.ownerId ?? null) as string | null,
			ownerUsername: (r.ownerUsername ?? null) as string | null,
			state: r.state as string,
			decidedBy: (r.decidedBy ?? null) as string | null,
			status: (r.op?.status ?? null) as string | null,
			note: (r.op?.blockedReason ?? r.op?.note ?? null) as string | null,
			change: describeOp(r.op),
			stale: r.state === 'pending' && now.getTime() - since > STALE_PENDING_MS,
			problems: (r.problems ?? []) as string[]
		}));
}
export type HeldOp = ReturnType<typeof heldOps>[number];

/** Held operations for many plans at once, keyed by KanbanMemo id. */
export async function heldOpsFor(kanbanMemoIds: string[]): Promise<Map<string, HeldOp[]>> {
	const out = new Map<string, HeldOp[]>();
	const ids = [...new Set(kanbanMemoIds.filter(Boolean))];
	if (!ids.length) return out;
	const rows: any[] = await KanbanMemo.find({ _id: { $in: ids } }).select('_id results status appliedAt createdAt').lean();
	for (const km of rows) out.set(String(km._id), heldOps(km));
	return out;
}

export function memoCard(m: any, held: HeldOp[] = []) {
	const transcript: string = m.transcript ?? '';
	const words = typeof m.wordCount === 'number' ? m.wordCount : countWords(transcript);
	const e = m.effects ?? {};
	return {
		id: String(m._id),
		kind: m.kind as string,
		speaker: (m.speaker?.username ?? null) as string | null,
		speakerId: (m.speaker?._id ?? null) as string | null,
		needsPerson: !!m.needsPerson,
		/** R3: "Initials JQ match two people". */
		ambiguousInitials: (m.ambiguousInitials ?? null) as string | null,
		matchedBy: (m.matchedBy ?? null) as string | null,
		title: (m.title ?? null) as string | null,
		recordedAt: m.recordedAt,
		labDay: labDay(m.recordedAt),
		wordCount: words,
		durationSec: (m.durationSec ?? null) as number | null,
		minutes: Math.round(((typeof m.durationSec === 'number' ? m.durationSec / 60 : words / WORDS_PER_MINUTE) || 0) * 10) / 10,
		minutesEstimated: typeof m.durationSec !== 'number',
		tasksCreated: (m.tasksCreated ?? 0) as number,
		createdTaskIds: (m.createdTaskIds ?? []) as string[],
		effects: {
			status: (e.status ?? null) as string | null,
			message: (e.message ?? null) as string | null,
			error: (e.error ?? null) as string | null,
			attempts: (e.attempts ?? 0) as number,
			llmUsed: !!e.llmUsed,
			kanbanMemoId: (e.kanbanMemoId ?? null) as string | null,
			reason: (e.reason ?? null) as string | null,
			unresolved: (e.unresolvedDismissedAt ? [] : (e.unresolved ?? [])) as string[],
			/** EOD changes to other people's items (they live on the KanbanMemo). */
			pending: held
		},
		staleAfterEffects: !!m.staleAfterEffects,
		edited: (m.revisions?.length ?? 0) > 0,
		deleted: !!m.sourceDeletedAt,
		transcriptPreview: transcript.length > PREVIEW_CHARS ? transcript.slice(0, PREVIEW_CHARS) + '…' : transcript
	};
}
export type MemoCard = ReturnType<typeof memoCard>;

export interface CreatedItem {
	id: string;
	title: string;
	trackingNumber: string | null;
	listStatus: string;
	assignee: string | null;
	/** Where the item can be seen: its owner's list, or the holding list. */
	href: string;
}

export async function itemsById(ids: string[]): Promise<Record<string, CreatedItem>> {
	const out: Record<string, CreatedItem> = {};
	if (!ids.length) return out;
	const tasks: any[] = await KanbanTask.find({ _id: { $in: ids } }).select('_id title trackingNumber listStatus status assignee').lean();
	for (const t of tasks) {
		out[String(t._id)] = {
			id: String(t._id),
			title: t.title,
			trackingNumber: t.trackingNumber ?? null,
			listStatus: deriveListStatus(t),
			assignee: t.assignee?.username ?? null,
			href: t.assignee?._id ? `/list/person/${t.assignee._id}` : '/list/holding'
		};
	}
	return out;
}

export async function loadInbox(
	opts: { kind?: string | null; speaker?: string | null; week?: string | null; needs?: string | null; limit?: number } = {}
) {
	await connectDB();
	const q: Record<string, unknown> = {};
	if (opts.kind) q.kind = opts.kind;
	if (opts.speaker) q['speaker.username'] = opts.speaker;
	if (opts.week) {
		const monday = weekOf(opts.week);
		q.recordedAt = { $gte: new Date(`${addDays(monday, -1)}T00:00:00Z`), $lte: new Date(`${addDays(monday, 8)}T23:59:59Z`) };
	}
	if (opts.needs === 'person') q.needsPerson = true;
	if (opts.needs === 'retry') q['effects.status'] = 'failed';
	if (opts.needs === 'stale') q.staleAfterEffects = true;
	const limit = Math.min(Math.max(Number(opts.limit) || 50, 1), 200);
	const rows: any[] = await VoiceMemo.find(q).select(CARD_FIELDS).sort({ recordedAt: -1 }).limit(limit).lean();
	const held = await heldOpsFor(rows.map((m) => m.effects?.kanbanMemoId));
	let memos = rows.map((m) => memoCard(m, held.get(String(m.effects?.kanbanMemoId ?? '')) ?? []));
	if (opts.week) {
		const monday = weekOf(opts.week);
		memos = memos.filter((m) => m.labDay >= monday && m.labDay <= addDays(monday, 6));
	}
	const items = await itemsById([...new Set(memos.flatMap((m) => [...m.createdTaskIds, ...m.effects.pending.map((p: any) => p.taskId)]))]);
	return { memos, items };
}

export async function loadMemoDetail(id: string) {
	await connectDB();
	const m: any = await VoiceMemo.findById(id).select('-raw').lean();
	if (!m) return null;
	const kmId = m.effects?.kanbanMemoId ? String(m.effects.kanbanMemoId) : null;
	const km: any = kmId ? await KanbanMemo.findById(kmId).select('_id status summary results appliedAt createdAt').lean() : null;
	const card = memoCard(m, km ? heldOps(km) : []);
	return {
		memo: {
			...card,
			transcript: m.transcript ?? '',
			tags: m.tags ?? [],
			deliveredBy: m.deliveredBy ?? null,
			speakerSource: m.speakerSource ?? 'key',
			revisions: m.revisions ?? [],
			audioUrl: m.audioUrl ?? null
		},
		/** The plan the memo parser made for an EOD, per operation (hub PRD 06 §7). */
		kanbanMemo: km
			? {
					id: String(km._id),
					status: km.status as string,
					summary: (km.summary ?? '') as string,
					results: (km.results ?? []).map((r: any, index: number) => ({
						index,
						kind: r.kind,
						taskId: r.taskId ?? null,
						title: r.title,
						state: r.state ?? (r.ok ? 'applied' : 'failed'),
						ownerUsername: r.ownerUsername ?? null,
						done: r.done ?? [],
						problems: r.problems ?? [],
						decidedBy: r.decidedBy ?? null,
						decidedAt: r.decidedAt ?? null
					}))
				}
			: null,
		items: await itemsById([...card.createdTaskIds, ...card.effects.pending.map((p: any) => p.taskId)])
	};
}

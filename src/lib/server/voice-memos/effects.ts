/**
 * Hub PRD 06 §6.4–6.8: what a stored voice note DOES.
 *
 *   spike    → list items through the list service (one without an LLM key).
 *   meeting  → stored; with an LLM key, proposed items land in holding.
 *   eod      → stored; with an LLM key, the memo parser (kanban/memo.ts) reads
 *              it. Changes to the speaker's own items apply at once; changes
 *              to other people's items wait on the KanbanMemo (results[n].state
 *              'pending') for the speaker, the owner or an admin.
 *   unsorted / experiment → nothing.
 *
 * Effects run once per note. runEffects() claims the memo (pending → running)
 * so two deliveries cannot both act, and the spike / meeting handlers skip
 * anything already created for the memo, so a retry only fills in what is
 * missing. An edit after effects ran never repeats them (ingest marks the memo
 * stale; a person presses Re-run).
 */
import { connectDB, VoiceMemo, KanbanTask, KanbanMemo, User, AuditLog, generateId } from '$lib/server/db';
import { createListItem, finishWithFollowUp, type Actor } from '$lib/server/list/service';
import { parseMemo, applyMemo, decideMemoOperations, type MemoOpResult } from '$lib/server/kanban/memo';
import { addProgressNote } from '$lib/server/kanban/people-board';
import { cutTitle, firstSentence, spikeItemTitle, REFILE_KINDS, type NoteKind } from './grammar';
import { extractItems, extractSpike, hasLlmKey, splitTranscript, MAX_LLM_TRANSCRIPT_CHARS, MAX_PROCESSABLE_CHARS, type DraftItem } from './llm';
import type { FollowUp } from '$lib/server/list/follow-up';
import { recordVoiceWrite, voiceReason } from './audit';
import { labDay } from './checkin';
import { SERVICE_USERNAME } from './ingest';

export class VoiceError extends Error {
	status: number;
	constructor(message: string, status = 400) {
		super(message);
		this.name = 'VoiceError';
		this.status = status;
	}
}

export type EffectStatus = 'pending' | 'running' | 'ok' | 'failed' | 'skipped';
interface EffectOutcome {
	status: 'ok' | 'skipped';
	message: string;
	llmUsed?: boolean;
	extra?: Record<string, unknown>;
}

const STUCK_MS = 5 * 60_000;
const MAX_ATTEMPTS = 3;
const SPIKE_MAX_ITEMS = 8;
const MEETING_MAX_ITEMS = 15;
const hasEffects = (kind: string) => kind === 'spike' || kind === 'meeting' || kind === 'eod';
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** R19: the speaker acts; a note nobody is named on acts as the service user. */
export function actorFor(memo: any): Actor {
	if (memo.needsPerson || !memo.speaker?._id || memo.speaker.username === SERVICE_USERNAME) {
		return { _id: 'system', username: SERVICE_USERNAME };
	}
	return { _id: String(memo.speaker._id), username: String(memo.speaker.username) };
}

/** R20: "for XX" → that person; holding / general → holding; else the speaker; nobody known → holding. */
export function defaultOwnerId(memo: any): string | null {
	if (memo.ownerHint?._id) return String(memo.ownerHint._id);
	if (memo.ownerHintHolding) return null;
	if (!memo.needsPerson && memo.speaker?._id && memo.speaker.username !== SERVICE_USERNAME) return String(memo.speaker._id);
	return null;
}

const footer = (memo: any) =>
	`Voice note ${memo._id}, recorded ${new Date(memo.recordedAt).toLocaleString('en-US', {
		timeZone: 'America/Chicago',
		dateStyle: 'medium',
		timeStyle: 'short'
	})}`;

async function team() {
	const users: any[] = await User.find({ isActive: { $ne: false } }).select('_id username firstName lastName').lean();
	return users
		.filter((u) => u.username !== SERVICE_USERNAME)
		.map((u) => ({ _id: String(u._id), username: String(u.username), name: [u.firstName, u.lastName].filter(Boolean).join(' ') || undefined }));
}

/** Create the drafts that are not there yet, recording each id on the memo as it is made. */
async function createItems(memo: any, source: 'voice:spike' | 'voice:meeting', drafts: { title: string; description: string; doneWhen?: string | null; assigneeId: string | null; project?: string; tags?: string[]; dueDate?: string | null }[]) {
	const actor = actorFor(memo);
	const already: any[] = await KanbanTask.find({ source, sourceRef: String(memo._id) }).select('_id title').lean();
	const have = new Set(already.map((t) => String(t.title).toLowerCase()));
	const ids: string[] = already.map((t) => String(t._id));
	if (ids.length) {
		await VoiceMemo.updateOne({ _id: memo._id }, { $addToSet: { createdTaskIds: { $each: ids }, linkedKanbanIds: { $each: ids } } });
	}
	for (const d of drafts) {
		const title = cutTitle(d.title);
		if (!title || have.has(title.toLowerCase())) continue;
		have.add(title.toLowerCase());
		const item = await createListItem(
			{
				title,
				description: d.description,
				...(d.doneWhen ? { doneWhen: d.doneWhen } : {}),
				assigneeId: d.assigneeId,
				project: d.project,
				tags: d.tags,
				dueDate: d.dueDate ?? undefined,
				source,
				sourceRef: String(memo._id)
			},
			actor
		);
		ids.push(item.id);
		await VoiceMemo.updateOne({ _id: memo._id }, { $addToSet: { createdTaskIds: item.id, linkedKanbanIds: item.id } });
		await recordVoiceWrite(item.id, memo, actor, `created '${title}'`);
	}
	await VoiceMemo.updateOne({ _id: memo._id }, { $set: { tasksCreated: ids.length } });
	return ids;
}

async function llmDrafts(
	memo: any,
	kind: 'spike' | 'meeting',
	max: number,
	people: Awaited<ReturnType<typeof team>>,
	chunk?: { text: string; index: number; of: number }
): Promise<DraftItem[]> {
	return extractItems({
		kind,
		title: memo.title ?? null,
		transcript: chunk?.text ?? memo.transcript ?? '',
		...(chunk && chunk.of > 1 ? { part: { index: chunk.index, of: chunk.of } } : {}),
		speaker: memo.needsPerson ? null : (memo.speaker?.username ?? null),
		recordedAt: new Date(memo.recordedAt),
		team: people.map((p) => ({ username: p.username, name: p.name })),
		max
	});
}

/** PRD 14 B: the open items a spike's speaker could be finishing. Nobody known → none, so no follow-up is attempted. */
async function spikeOpenTasks(memo: any) {
	const actor = actorFor(memo);
	if (actor._id === 'system') return [];
	const rows: any[] = await KanbanTask.find({ 'assignee._id': actor._id, archived: { $ne: true }, status: { $nin: ['done', 'declined'] } })
		.select('_id trackingNumber title')
		.lean();
	return rows.slice(0, 100).map((t) => ({ taskId: String(t._id), number: (t.trackingNumber ?? null) as string | null, title: String(t.title ?? '') }));
}

/**
 * PRD 14 B: "finished X, next is Y" in a spike. Each follow-up goes through the
 * same service function as the "Done, next…" box. One that fails is not lost:
 * its next step comes back as a plain draft for the note's default owner.
 */
async function applySpikeFollowUps(memo: any, followUps: FollowUp[], fallbackOwner: string | null) {
	const actor = actorFor(memo);
	const ids: string[] = [];
	const failed: Parameters<typeof createItems>[2] = [];
	for (const f of followUps) {
		try {
			const out = await finishWithFollowUp(f.taskId, { title: cutTitle(f.title), description: [f.description, footer(memo)].filter(Boolean).join('\n\n') }, actor);
			ids.push(out.next.id);
			await VoiceMemo.updateOne({ _id: memo._id }, { $addToSet: { createdTaskIds: out.next.id, linkedKanbanIds: { $each: [out.next.id, f.taskId] } }, $inc: { tasksCreated: 1 } });
			await recordVoiceWrite(f.taskId, memo, actor, `done; next is '${out.next.title}'`);
			await recordVoiceWrite(out.next.id, memo, actor, `created '${out.next.title}' as a follow-up`);
		} catch (e) {
			console.error('[voice] spike follow-up failed, keeping it as a plain item', (e as Error)?.message);
			failed.push({ title: f.title, description: [f.description, footer(memo)].filter(Boolean).join('\n\n'), assigneeId: fallbackOwner });
		}
	}
	return { ids, failed };
}

async function runSpike(memo: any): Promise<EffectOutcome> {
	// R24: whatever the status says, a spike that already made items makes no more.
	if (memo.createdTaskIds?.length) return { status: 'ok', message: `Created ${plural(memo.createdTaskIds.length, 'item')}` };

	const fallback = defaultOwnerId(memo);
	const transcript: string = (memo.transcript ?? '').trim();
	let drafts: Parameters<typeof createItems>[2] = [];
	let followUps: FollowUp[] = [];
	let llmUsed = false;

	if (transcript.length > MAX_PROCESSABLE_CHARS) throw new Error(tooLong(transcript));
	if (hasLlmKey() && transcript && transcript.length <= MAX_LLM_TRANSCRIPT_CHARS) {
		try {
			const people = await team();
			const byName = new Map(people.map((p) => [p.username, p._id]));
			const out = await extractSpike({
				title: memo.title ?? null,
				transcript,
				speaker: memo.needsPerson ? null : (memo.speaker?.username ?? null),
				recordedAt: new Date(memo.recordedAt),
				team: people.map((p) => ({ username: p.username, name: p.name })),
				max: SPIKE_MAX_ITEMS,
				openTasks: await spikeOpenTasks(memo)
			});
			followUps = out.followUps;
			drafts = out.items.map((it) => ({
				title: it.title,
				description: [it.description, footer(memo)].filter(Boolean).join('\n\n'),
				doneWhen: it.doneWhen,
				assigneeId: it.owner === 'holding' ? null : it.owner ? (byName.get(it.owner) ?? fallback) : fallback,
				tags: it.tags,
				dueDate: it.dueDate
			}));
			llmUsed = drafts.length > 0 || followUps.length > 0;
		} catch (e) {
			// R22: any LLM failure falls back to the one-item path.
			console.error('[voice] spike LLM pass failed, falling back to one item', (e as Error)?.message);
			drafts = [];
			followUps = [];
		}
	}
	// PRD 14 B: follow-ups first. The no-LLM path never has any.
	const followed = await applySpikeFollowUps(memo, followUps, fallback);
	drafts.push(...followed.failed);
	if (!drafts.length && followed.ids.length) return { status: 'ok', message: `Created ${plural(followed.ids.length, 'item')}`, llmUsed };
	if (!drafts.length) {
		drafts = [
			{
				title: spikeItemTitle({
					restTitle: memo.restTitle,
					title: memo.title,
					transcript,
					matchedBy: memo.matchedBy,
					speakerName: actorFor(memo).username,
					day: labDay(memo.recordedAt)
				}),
				description: [transcript, footer(memo)].filter(Boolean).join('\n\n'),
				assigneeId: fallback
			}
		];
	}
	const ids = await createItems(memo, 'voice:spike', drafts);
	if (followed.ids.length) await VoiceMemo.updateOne({ _id: memo._id }, { $set: { tasksCreated: ids.length + followed.ids.length } });
	return { status: 'ok', message: `Created ${plural(ids.length + followed.ids.length, 'item')}`, llmUsed };
}

async function runMeeting(memo: any): Promise<EffectOutcome> {
	// A chunked meeting that stopped part-way (R27) carries on; a finished one proposes nothing more.
	const partWay = (memo.effects?.chunksDone ?? 0) < (memo.effects?.chunksTotal ?? 0);
	if (memo.createdTaskIds?.length && !partWay) return { status: 'ok', message: `Proposed ${plural(memo.createdTaskIds.length, 'item')} in holding` };
	const transcript: string = (memo.transcript ?? '').trim();
	// R27: past the hard limit the note is stored and not processed, key or no key.
	if (transcript.length > MAX_PROCESSABLE_CHARS) throw new Error(tooLong(transcript));
	if (!hasLlmKey()) return { status: 'skipped', message: 'Stored. No LLM key, so no items were proposed.' };
	if (!transcript) return { status: 'skipped', message: 'Stored' };
	const people = await team();
	const project = memo.restTitle ? cutTitle(memo.restTitle, 80) : undefined;
	// R27: one call per chunk. Items are created chunk by chunk, so a retry after a
	// failed chunk only adds what is missing; createItems() drops repeated titles.
	const chunks = transcript.length > MAX_LLM_TRANSCRIPT_CHARS ? splitTranscript(transcript) : [transcript];
	let ids: string[] = memo.createdTaskIds ?? [];
	const from = partWay && memo.effects.chunksTotal === chunks.length ? memo.effects.chunksDone : 0;
	if (chunks.length > 1) await VoiceMemo.updateOne({ _id: memo._id }, { $set: { 'effects.chunksTotal': chunks.length, 'effects.chunksDone': from } });
	for (let i = from; i < chunks.length; i++) {
		const items = await llmDrafts(memo, 'meeting', MEETING_MAX_ITEMS, people, { text: chunks[i], index: i + 1, of: chunks.length });
		// R26: every item goes to holding; a suggested owner is the first line of the description.
		ids = await createItems(
			memo,
			'voice:meeting',
			items.map((it) => ({
				title: it.title,
				description: [it.owner && it.owner !== 'holding' ? `Suggested owner: ${it.owner}` : null, it.description, footer(memo)]
					.filter(Boolean)
					.join('\n\n'),
				doneWhen: it.doneWhen,
				assigneeId: null,
				project,
				tags: it.tags,
				dueDate: it.dueDate
			}))
		);
		if (chunks.length > 1) await VoiceMemo.updateOne({ _id: memo._id }, { $set: { 'effects.chunksDone': i + 1 } });
	}
	return { status: 'ok', message: ids.length ? `Proposed ${plural(ids.length, 'item')} in holding` : 'Stored. Nothing to propose.', llmUsed: true };
}

const tooLong = (transcript: string) => `Transcript too long to process (${transcript.length} characters). Split the recording.`;

/** "3 changes applied, 1 waiting for alejandro" — from the plan's per-operation results. */
export function eodMessage(results: Pick<MemoOpResult, 'state' | 'ownerUsername' | 'problems'>[]): string {
	const done = results.filter((r) => r.state === 'applied' || r.state === 'confirmed').length;
	const waiting = results.filter((r) => r.state === 'pending');
	const rejected = results.filter((r) => r.state === 'rejected').length;
	const failed = results.filter((r) => r.state === 'failed').length;
	const problems = results.reduce((n, r) => n + (r.problems?.length ?? 0), 0);
	const who = [...new Set(waiting.map((p) => p.ownerUsername).filter(Boolean))].join(', ');
	return (
		`${plural(done, 'change')} applied` +
		(waiting.length ? `, ${waiting.length} waiting for ${who || 'a person'}` : '') +
		(rejected ? `, ${rejected} rejected` : '') +
		(failed ? `, ${failed} failed` : '') +
		(problems && !failed ? `, ${plural(problems, 'problem')}` : '')
	);
}

async function runEod(memo: any): Promise<EffectOutcome> {
	// R30: nobody to parse it for yet.
	if (memo.needsPerson) return { status: 'skipped', message: 'Whose end of day is this?' };
	if (!hasLlmKey()) return { status: 'skipped', message: 'Stored' };
	const transcript: string = (memo.transcript ?? '').trim();
	if (!transcript) return { status: 'skipped', message: 'Stored' };
	if (transcript.length > MAX_LLM_TRANSCRIPT_CHARS) throw new Error(tooLong(transcript));

	const speaker = { _id: String(memo.speaker._id), username: String(memo.speaker.username) };
	// A plan that was already made for this note is never made twice; one that was
	// parsed but not applied (a crash in between) is applied now.
	let kanbanMemoId: string | null = memo.effects?.kanbanMemoId ?? null;
	if (kanbanMemoId) {
		const km: any = await KanbanMemo.findById(kanbanMemoId).select('status results').lean();
		if (km && km.status !== 'parsed') return { status: 'ok', message: memo.effects?.message ?? eodMessage(km.results ?? []), llmUsed: true };
		if (!km) kanbanMemoId = null;
	}
	if (!kanbanMemoId) {
		// R29. The note's initials say whose day this is; the plan cannot move it to someone else.
		const parsed = await parseMemo({
			transcript,
			source: 'voice',
			recordedAt: new Date(memo.recordedAt),
			submitter: speaker,
			voice: { memoId: String(memo._id), origin: 'eod' }
		});
		kanbanMemoId = parsed.memoId;
		await VoiceMemo.updateOne({ _id: memo._id }, { $set: { 'effects.kanbanMemoId': kanbanMemoId } });
	}

	// R31: own items and holding items at once; other people's items wait on the KanbanMemo.
	const applied = await applyMemo(kanbanMemoId, { ...speaker, via: 'system' }, undefined, { confirmOthersFor: speaker });

	// A follow-up (PRD 14 B) is an update that also made an item: `newTaskId`.
	const created = applied.results.flatMap((r) => (r.kind === 'create' ? [r.taskId] : [r.newTaskId])).filter((id): id is string => !!id);
	if (created.length) {
		await VoiceMemo.updateOne(
			{ _id: memo._id },
			{ $addToSet: { createdTaskIds: { $each: created }, linkedKanbanIds: { $each: created } }, $inc: { tasksCreated: created.length } }
		);
	}
	const touched = applied.results.filter((r) => r.kind === 'update' && r.taskId && r.state === 'applied' && r.done.length);
	if (touched.length) await VoiceMemo.updateOne({ _id: memo._id }, { $addToSet: { linkedKanbanIds: { $each: touched.map((r) => r.taskId as string) } } });
	for (const r of applied.results) {
		if (r.taskId && r.state === 'applied' && r.done.length) await recordVoiceWrite(r.taskId, memo, speaker, r.done.join('; '));
	}
	return { status: 'ok', message: eodMessage(applied.results), llmUsed: true, extra: { 'effects.unresolved': applied.unresolved ?? [] } };
}

/**
 * Run the effect of one memo, if it is waiting (R16). Returns null when there
 * was nothing to claim (already running, already done, or not found).
 */
export async function runEffects(memoId: string): Promise<{ status: EffectStatus; message: string } | null> {
	await connectDB();
	const memo: any = await VoiceMemo.findOneAndUpdate(
		{ _id: memoId, 'effects.status': 'pending' },
		{ $set: { 'effects.status': 'running', 'effects.startedAt': new Date() }, $inc: { 'effects.attempts': 1 } },
		{ returnDocument: 'after' }
	).lean();
	if (!memo) return null;

	try {
		const out: EffectOutcome =
			memo.kind === 'spike'
				? await runSpike(memo)
				: memo.kind === 'meeting'
					? await runMeeting(memo)
					: memo.kind === 'eod'
						? await runEod(memo)
						: { status: 'skipped', message: 'Stored' };
		await VoiceMemo.updateOne(
			{ _id: memoId },
			{
				$set: {
					'effects.status': out.status,
					'effects.kind': memo.kind,
					'effects.ranAt': new Date(),
					'effects.llmUsed': !!out.llmUsed,
					'effects.message': out.message,
					'effects.reason': voiceReason(memo),
					'effects.error': null,
					...(out.extra ?? {})
				}
			}
		);
		return { status: out.status, message: out.message };
	} catch (e) {
		const error = String((e as Error)?.message ?? e).slice(0, 500);
		console.error('[voice] effect failed', { memoId, kind: memo.kind, error });
		await VoiceMemo.updateOne(
			{ _id: memoId },
			{ $set: { 'effects.status': 'failed', 'effects.kind': memo.kind, 'effects.ranAt': new Date(), 'effects.error': error, 'effects.message': 'Failed' } }
		);
		return { status: 'failed', message: error };
	}
}

/** R18: pick up effects that never finished, and failed ones that still have attempts left. */
export async function requeueStuck(now = new Date()): Promise<number> {
	await connectDB();
	const stale = new Date(now.getTime() - STUCK_MS);
	const rows: any[] = await VoiceMemo.find({
		$or: [
			{ 'effects.status': { $in: ['pending', 'running'] }, updatedAt: { $lt: stale } },
			{ 'effects.status': 'failed', 'effects.attempts': { $lt: MAX_ATTEMPTS }, updatedAt: { $lt: stale } }
		]
	})
		.select('_id')
		.limit(5)
		.lean();
	for (const r of rows) {
		await VoiceMemo.updateOne({ _id: r._id, 'effects.status': { $in: ['running', 'failed'] } }, { $set: { 'effects.status': 'pending' } });
		await runEffects(String(r._id));
	}
	return rows.length;
}

// ---------------------------------------------------------------------------
// Actions a person takes in the inbox
// ---------------------------------------------------------------------------

/** R37: a person sets the kind (and the speaker). Effects run for the new kind unless they already ran. */
export async function refileMemo(memoId: string, input: { kind: unknown; speakerId?: unknown }, actor: Actor) {
	await connectDB();
	const kind = String(input.kind ?? '') as NoteKind;
	if (!(REFILE_KINDS as readonly string[]).includes(kind)) throw new VoiceError('Unknown kind', 400);
	const memo: any = await VoiceMemo.findById(memoId).lean();
	if (!memo) throw new VoiceError('Voice note not found', 404);

	const set: Record<string, unknown> = { kind, matchedBy: 'refiled' };
	let person: { _id: string; username: string } | null = null;
	const speakerId = typeof input.speakerId === 'string' ? input.speakerId.trim() : '';
	if (speakerId) {
		const u: any = await User.findOne({ _id: speakerId, isActive: { $ne: false } }).select('_id username').lean();
		if (!u) throw new VoiceError('That person is not an active user', 400);
		person = { _id: String(u._id), username: String(u.username) };
		Object.assign(set, { speaker: person, needsPerson: false });
	}
	const ran = memo.effects?.status === 'ok';
	if (!ran) {
		Object.assign(set, {
			'effects.status': hasEffects(kind) ? 'pending' : 'skipped',
			'effects.kind': kind,
			'effects.attempts': 0,
			'effects.error': null,
			'effects.message': hasEffects(kind) ? null : 'Stored'
		});
	}
	await VoiceMemo.updateOne({ _id: memoId }, { $set: set });
	await AuditLog.create({
		_id: generateId(),
		tableName: 'voice_memos',
		recordId: memoId,
		action: 'UPDATE',
		oldData: { kind: memo.kind, matchedBy: memo.matchedBy, speaker: memo.speaker?.username ?? null, needsPerson: !!memo.needsPerson },
		newData: { kind, matchedBy: 'refiled', speaker: person?.username ?? memo.speaker?.username ?? null, effectsQueued: !ran && hasEffects(kind) },
		reason: 'Voice note re-filed',
		changedAt: new Date(),
		changedBy: actor.username
	});
	const effect = !ran && hasEffects(kind) ? await runEffects(memoId) : null;
	return { memoId, kind, effect };
}

/** Re-run (R24) and Retry (R18). A spike that already made items only gets a note on each; nothing is created. */
export async function rerunMemo(memoId: string, actor: Actor) {
	await connectDB();
	const memo: any = await VoiceMemo.findById(memoId).lean();
	if (!memo) throw new VoiceError('Voice note not found', 404);
	const status = memo.effects?.status;
	if (status === 'running' && Date.now() - new Date(memo.effects?.startedAt ?? 0).getTime() < STUCK_MS) {
		throw new VoiceError('Already running', 409);
	}
	if (status === 'ok') {
		let noted = 0;
		if (memo.kind === 'spike' && memo.staleAfterEffects) {
			const line = `Voice note edited: ${firstSentence(memo.transcript) || memo.title || ''}`.slice(0, 600);
			for (const id of memo.createdTaskIds ?? []) {
				await addProgressNote(id, line, { _id: actor._id, username: actor.username, via: 'ui' });
				await recordVoiceWrite(id, memo, actor, 'note edited after it was processed; a note was added', { event: 'voice.rerun' });
				noted++;
			}
		}
		await VoiceMemo.updateOne({ _id: memoId }, { $set: { staleAfterEffects: false } });
		return { memoId, effect: { status: 'ok' as const, message: noted ? `Noted on ${plural(noted, 'item')}` : 'Nothing to do' } };
	}
	await VoiceMemo.updateOne(
		{ _id: memoId },
		{ $set: { 'effects.status': hasEffects(memo.kind) ? 'pending' : 'skipped', 'effects.attempts': 0, 'effects.error': null, staleAfterEffects: false } }
	);
	return { memoId, effect: await runEffects(memoId) };
}

/**
 * R34: confirm or reject EOD changes that touch someone else's item. `id` is
 * the KanbanMemo that holds the plan (a voice memo id is accepted too and
 * followed to its plan). Permission is checked per operation in memo.ts.
 */
export async function decideProposals(
	id: string,
	decisions: { index: number; decision: 'confirm' | 'reject' }[],
	user: { _id: string; username: string; isAdmin: boolean }
) {
	await connectDB();
	let kanbanMemoId = id;
	if (!(await KanbanMemo.findById(id).select('_id').lean())) {
		const byVoice: any = await VoiceMemo.findById(id).select('effects.kanbanMemoId').lean();
		if (!byVoice?.effects?.kanbanMemoId) throw new VoiceError('Nothing is waiting on that note', 404);
		kanbanMemoId = String(byVoice.effects.kanbanMemoId);
	}
	const out = await decideMemoOperations(kanbanMemoId, decisions, user);
	if (out.voiceMemoId) {
		const memo: any = await VoiceMemo.findById(out.voiceMemoId).select('_id kind speaker').lean();
		if (memo) {
			const confirmed = out.results.filter((r) => r.state === 'confirmed' && r.taskId);
			for (const r of confirmed) {
				// Both names are on the record: the speaker who said it and the person who confirmed it.
				await recordVoiceWrite(r.taskId as string, memo, user, r.done.join('; ') || 'confirmed', { confirmedBy: user.username, event: 'voice.confirmed' });
			}
			const km: any = await KanbanMemo.findById(kanbanMemoId).select('results').lean();
			await VoiceMemo.updateOne(
				{ _id: memo._id },
				{
					$set: { 'effects.message': eodMessage(km?.results ?? []) },
					...(confirmed.length ? { $addToSet: { linkedKanbanIds: { $each: confirmed.map((r) => r.taskId) } } } : {})
				}
			);
		}
	}
	return { results: out.results.map(({ index, state, error }) => ({ index, state, ...(error ? { error } : {}) })), status: out.status };
}

/**
 * Hub PRD 14 C2: what a meeting note does. The transcript is parsed into parts:
 *
 *   plans          → draft planning documents linked to the memo (a person
 *                    edits and finalizes them; nothing becomes work before that)
 *   loose tasks    → proposals in Holding, as meeting items always were
 *   decisions, open questions → stored on the memo (parts)
 *
 * Without an LLM key the meeting is stored with empty parts and the state
 * "Not parsed yet"; a person presses Re-run once a key is there. Every run
 * replaces the memo's drafts that are still drafts and never touches a
 * finalized plan; loose tasks already proposed are not proposed twice.
 *
 * effects.ts calls runMeetingParts() from its meeting branch and hands in the
 * helpers it owns, so this file does not import it.
 */
import type { Actor } from '$lib/server/list/service';
import { replaceMemoDrafts } from '$lib/server/plans/service';
import { hasLlmKey, splitTranscript, MAX_LLM_TRANSCRIPT_CHARS, MAX_PROCESSABLE_CHARS } from './llm';
import { mergeMeetingParts, parseMeetingChunk, type MeetingParts } from './meeting-llm';

export const KEPT_MESSAGE = 'No LLM key is set, so the meeting was not parsed again. The earlier result is kept.';
export const NOT_PARSED_MESSAGE = 'Not parsed yet. No LLM key is set, so the meeting was only stored.';

export interface LooseTaskDraft {
	title: string;
	description: string;
	doneWhen?: string | null;
	assigneeId: string | null;
	project?: string;
}

export interface MeetingDeps {
	actor: Actor;
	/** Active people, for owners. */
	team: () => Promise<{ _id: string; username: string; name?: string }[]>;
	/** Propose loose tasks to Holding; returns every item id the memo has made. Skips titles already made. */
	createItems: (drafts: LooseTaskDraft[]) => Promise<string[]>;
	/** "Voice note <id>, recorded …" — the provenance line under each item's description. */
	footer: string;
	/** Trim a title to what a list item can carry. */
	cutTitle: (s: string, max?: number) => string;
}

export interface MeetingOutcome {
	status: 'ok' | 'skipped';
	message: string;
	llmUsed?: boolean;
	extra?: Record<string, unknown>;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "2 draft plans, 3 loose tasks in holding, 4 decisions, 1 open question" */
export function meetingMessage(c: { drafts: number; looseTasks: number; decisions: number; openQuestions: number }): string {
	if (!c.drafts && !c.looseTasks && !c.decisions && !c.openQuestions) return 'Parsed. Nothing to propose.';
	return [
		plural(c.drafts, 'draft plan'),
		`${plural(c.looseTasks, 'loose task')} in holding`,
		plural(c.decisions, 'decision'),
		plural(c.openQuestions, 'open question')
	].join(', ');
}

const tooLong = (n: number) => `Transcript too long to process (${n} characters). Split the recording.`;

/** Read every chunk in order; each call is told the plans found so far. */
export async function parseMeetingTranscript(memo: any, people: { username: string; name?: string }[]): Promise<{ parts: MeetingParts; chunks: number }> {
	const transcript: string = (memo.transcript ?? '').trim();
	const chunks = transcript.length > MAX_LLM_TRANSCRIPT_CHARS ? splitTranscript(transcript) : [transcript];
	const found: MeetingParts[] = [];
	for (let i = 0; i < chunks.length; i++) {
		found.push(
			await parseMeetingChunk({
				title: memo.title ?? null,
				transcript: chunks[i],
				speaker: memo.needsPerson ? null : (memo.speaker?.username ?? null),
				recordedAt: new Date(memo.recordedAt),
				team: people.map((p) => ({ username: p.username, name: p.name })),
				...(chunks.length > 1 ? { part: { index: i + 1, of: chunks.length }, earlierPlans: mergeMeetingParts(found).plans.map((p) => p.title) } : {})
			})
		);
	}
	return { parts: found.length === 1 ? found[0] : mergeMeetingParts(found), chunks: chunks.length };
}

export async function runMeetingParts(memo: any, deps: MeetingDeps): Promise<MeetingOutcome> {
	const transcript: string = (memo.transcript ?? '').trim();
	// R27 (PRD 06): past the hard limit the note is stored and not processed, key or no key.
	if (transcript.length > MAX_PROCESSABLE_CHARS) throw new Error(tooLong(transcript.length));
	// Stored with empty parts, so the meeting page has its sections and says "not parsed yet".
	const blank = memo.parts ? {} : { parts: { decisions: [], openQuestions: [], looseTasks: [], planIds: [], parsedAt: null } };
	if (!hasLlmKey()) {
		// A re-run with no key keeps what an earlier run found.
		return memo.parts?.parsedAt ? { status: 'ok', message: KEPT_MESSAGE } : { status: 'skipped', message: NOT_PARSED_MESSAGE, extra: blank };
	}
	if (!transcript) return { status: 'skipped', message: 'Stored', extra: blank };

	const people = await deps.team();
	const { parts, chunks } = await parseMeetingTranscript(memo, people);

	const { planIds, drafts } = await replaceMemoDrafts(memo, parts.plans, deps.actor);

	// PRD 06 R26, unchanged: every loose task goes to Holding; a suggested owner is the first line of its description.
	const project = memo.restTitle ? deps.cutTitle(memo.restTitle, 80) : undefined;
	const ids = await deps.createItems(
		parts.looseTasks.map((t) => ({
			title: t.title,
			description: [t.ownerUsername ? `Suggested owner: ${t.ownerUsername}` : null, t.description || null, deps.footer].filter(Boolean).join('\n\n'),
			doneWhen: t.doneWhen || null,
			assigneeId: null,
			project
		}))
	);

	return {
		status: 'ok',
		message: meetingMessage({ drafts, looseTasks: ids.length, decisions: parts.decisions.length, openQuestions: parts.openQuestions.length }),
		llmUsed: true,
		extra: {
			'parts.decisions': parts.decisions,
			'parts.openQuestions': parts.openQuestions,
			'parts.looseTasks': parts.looseTasks.map((t) => ({ title: t.title, description: t.description, doneWhen: t.doneWhen, ownerUsername: t.ownerUsername })),
			'parts.planIds': planIds,
			'parts.parsedAt': new Date(),
			'effects.chunksTotal': chunks,
			'effects.chunksDone': chunks
		}
	};
}

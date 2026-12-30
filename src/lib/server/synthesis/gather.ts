/**
 * Nightly synthesis (hub PRD 18 §2): turning one lab day's records into the
 * input of the nightly call, and the plain summary used when no model writes
 * it. Pure — no database, no model call. Tested in gather.test.ts.
 *
 * Inputs are lean rows from voice_memos, planning_documents (draft plan
 * titles), agent_sessions, hub_session_notes, audit_log (list changes only) and
 * kanban_tasks. Every item that goes in gets a short id ('n1', 'h3', 'c12') the
 * model cites in `sources`.
 */
import { labDay } from '../voice-memos/checkin.js';
import { parseCommit } from '../list/activity-logic.js';

/** R8: the whole user message is at most this many bytes. */
export const MAX_INPUT_BYTES = 120 * 1024;
export const LIMITS = {
	holding: 80, // R5
	listItems: 60, // open items sent per person
	meetings: 20,
	trail: 120,
	trailChars: 2000,
	listChanges: 300,
	commits: 200,
	cutFloor: 400 // a transcript is never cut below this many characters
};

export type Person = { _id: string; username: string };

export interface RawDay {
	day: string;
	people: Person[];
	/** voice_memos recorded around the day (the function keeps the ones on it). */
	memos: any[];
	/** { _id, title } of the draft plans the day's meetings produced. */
	plans: any[];
	/** agent_sessions that ended on the day, with their receipt. */
	sessions: any[];
	/** hub_session_notes rows of the day (PRD 17); [] when the collection does not exist. */
	sessionNotes: any[];
	/** audit_log rows of the day for list changes (tableName kanban_tasks, via list). */
	audits: any[];
	/** Each person's open items in list order (ListItem rows from the list service). */
	lists: { username: string; items: any[] }[];
	/** Holding items, newest first (ListItem rows). */
	holding: any[];
	/** Titles for tasks the audit rows or sessions name that are not open any more. */
	otherTasks?: any[];
}

export type ListLine = { taskId: string; number: string | null; title: string; status: string; doneWhen: string | null; waitingOn: string | null; waitingReason: string | null };

export interface DayInput {
	day: string;
	eodNotes: { id: string; speaker: string | null; text: string }[];
	spikes: { id: string; speaker: string | null; title: string | null; text: string }[];
	meetings: { id: string; title: string; decisions: string[]; openQuestions: string[]; looseTasks: { title: string; owner: string | null }[]; draftPlans: string[] }[];
	sessionTrail: { id: string; kind: string; session: string | null; task: string | null; taskId: string | null; by: string | null; text: string }[];
	listChanges: { id: string; change: string; task: string | null; taskId: string; by: string | null; detail: string | null }[];
	commits: { id: string; session: string | null; task: string | null; taskId: string | null; by: string | null; hash: string | null; subject: string }[];
	lists: { username: string; items: ListLine[] }[];
	holding: { taskId: string; number: string | null; title: string }[];
	noNoteFrom: string[];
	inputCut: boolean;
}

/** What the model's answer is checked against. */
export interface Known {
	usernames: string[];
	/** Open and holding task ids. */
	taskIds: string[];
	/** 'TASK-123' → task id, for an answer that names the number in place of the id. */
	byNumber: Record<string, string>;
	/** task id → owner's username (null in holding). */
	ownerOf: Record<string, string | null>;
	sourceIds: string[];
}

const oneLine = (s: unknown) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '');
const clip = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, max).replace(/\s+\S*$/, '')}…`);
const orNull = (s: unknown) => oneLine(s) || null;
const strings = (v: unknown, max = 40): string[] => (Array.isArray(v) ? v.map(oneLine).filter(Boolean).slice(0, max) : []);
const within = (d: unknown, day: string) => !!d && !isNaN(new Date(d as any).getTime()) && labDay(new Date(d as any)) === day;
const time = (d: unknown) => (d ? new Date(d as any).getTime() || 0 : 0);
const label = (t: any) => (t ? `${t.trackingNumber ? `${t.trackingNumber} ` : ''}${oneLine(t.title)}`.trim() || null : null);

const idOf = (t: any) => String(t?.id ?? t?._id ?? '');
/** Routine chores and the system's own reminders (review items) are not work the model should propose on. */
const isWork = (t: any) => !!t && !!idOf(t) && !!oneLine(t.title) && !t.routine && !String(t.source ?? '').startsWith('system:');

/** A list change worth telling the model about, in a word; null for the rest (edits, reorders, notes). */
export function changeOf(row: any): { change: string; detail: string | null } | null {
	const d = row?.newData ?? {};
	switch (d.event) {
		case 'list.create':
			return { change: 'created', detail: d.assignee ? `on ${d.assignee}'s list` : 'in holding' };
		case 'list.status':
			if (d.to === 'done') return { change: 'done', detail: orNull(d.reason) };
			if (d.to === 'dropped') return { change: 'dropped', detail: orNull(d.reason) };
			if (d.to === 'waiting') return { change: 'set_waiting', detail: orNull([d.waitingOn && `on ${d.waitingOn}`, d.reason].filter(Boolean).join(': ')) };
			if (d.to === 'doing') return { change: 'started', detail: null };
			return null;
		case 'list.assign':
			if (d.kind === 'holding' || !d.to) return { change: 'moved_to_holding', detail: d.from ? `from ${d.from}` : null };
			return { change: 'reassigned', detail: `${d.from ?? 'holding'} to ${d.to}` };
		case 'list.follow_up':
			return { change: 'followed_up', detail: orNull(d.followedBy?.title) };
		default:
			return null;
	}
}

/**
 * Sort one lab day's records into the input for the nightly call. Deleted notes
 * and notes with no words are left out. A meeting contributes its parsed parts,
 * never its transcript (R1).
 */
export function buildInput(raw: RawDay): { input: DayInput; known: Known; sourceLines: { id: string; label: string; text: string }[] } {
	const day = raw.day;
	const people = (raw.people ?? []).filter((p) => p?.username);
	const usernames = people.map((p) => p.username);
	const isPerson = new Set(usernames.map((u) => u.toLowerCase()));
	const sourceLines: { id: string; label: string; text: string }[] = [];
	const counters: Record<string, number> = {};
	const id = (prefix: string, lbl: string, text: string) => {
		counters[prefix] = (counters[prefix] ?? 0) + 1;
		const ref = `${prefix}${counters[prefix]}`;
		sourceLines.push({ id: ref, label: clip(oneLine(lbl), 120), text: clip(oneLine(text), 400) });
		return ref;
	};

	const taskById = new Map<string, any>();
	for (const t of [...(raw.otherTasks ?? []), ...(raw.holding ?? []), ...(raw.lists ?? []).flatMap((l) => l.items ?? [])]) if (idOf(t)) taskById.set(idOf(t), t);

	const input: DayInput = { day, eodNotes: [], spikes: [], meetings: [], sessionTrail: [], listChanges: [], commits: [], lists: [], holding: [], noNoteFrom: [], inputCut: false };

	// R1: voice notes.
	const planTitle = new Map((raw.plans ?? []).map((p: any) => [String(p._id), oneLine(p.title)]));
	const memos = (raw.memos ?? []).filter((m) => m && !m.sourceDeletedAt && within(m.recordedAt, day)).sort((a, b) => time(a.recordedAt) - time(b.recordedAt));
	const reported = new Set<string>();
	for (const m of memos) {
		const speaker = m.needsPerson ? null : orNull(m.speaker?.username);
		const text = oneLine(m.transcript);
		if (m.kind === 'eod') {
			if (!text) continue;
			if (speaker) reported.add(speaker.toLowerCase());
			input.eodNotes.push({ id: id('n', `End-of-day note, ${speaker ?? 'no person named'}`, text), speaker, text });
		} else if (m.kind === 'spike') {
			if (!text) continue;
			const title = orNull(m.restTitle) ?? orNull(m.title);
			input.spikes.push({ id: id('s', `Spike${title ? `: ${title}` : ''}, ${speaker ?? 'no person named'}`, text), speaker, title, text });
		} else if (m.kind === 'meeting' && input.meetings.length < LIMITS.meetings) {
			const title = orNull(m.restTitle) ?? orNull(m.title) ?? `Meeting ${day}`;
			const decisions = strings(m.parts?.decisions).map((t) => clip(t, 400));
			const openQuestions = strings(m.parts?.openQuestions).map((t) => clip(t, 400));
			const looseTasks = (Array.isArray(m.parts?.looseTasks) ? m.parts.looseTasks : [])
				.map((t: any) => ({ title: clip(oneLine(t?.title), 200), owner: orNull(t?.ownerUsername) }))
				.filter((t: any) => t.title)
				.slice(0, 40);
			const draftPlans = strings(m.parts?.planIds).map((p) => planTitle.get(p) ?? '').filter(Boolean);
			if (!decisions.length && !openQuestions.length && !looseTasks.length && !draftPlans.length) continue;
			input.meetings.push({ id: id('m', `Meeting: ${title}`, decisions.concat(openQuestions).join(' · ') || draftPlans.join(' · ')), title, decisions, openQuestions, looseTasks, draftPlans });
		}
	}

	// R2 and R4: the session trail (handoff notes, then session notes) and the commits sessions reported.
	const sessions = (raw.sessions ?? []).filter((s) => s && within(s.endedAt, day)).sort((a, b) => time(a.endedAt) - time(b.endedAt));
	const trail: { at: number; kind: string; session: string | null; taskId: string | null; by: string | null; text: string }[] = [];
	for (const s of sessions) {
		const taskId = s.taskId ? String(s.taskId) : null;
		const by = orNull(s.requestedBy?.username);
		const summary = typeof s.receipt?.summary === 'string' ? s.receipt.summary.trim() : '';
		if (summary) trail.push({ at: time(s.endedAt), kind: 'handoff', session: orNull(s.sessionName), taskId, by, text: summary });
		for (const line of Array.isArray(s.receipt?.commits) ? s.receipt.commits : []) {
			const c = parseCommit(line);
			if (!c || input.commits.length >= LIMITS.commits) continue;
			const task = label(taskById.get(taskId ?? '')) ?? label({ trackingNumber: s.trackingNumber, title: s.taskTitle });
			input.commits.push({ id: id('c', `Commit${task ? ` on ${task}` : ''}`, c.subject), session: orNull(s.sessionName), task, taskId, by, hash: c.hash, subject: clip(oneLine(c.subject), 200) });
		}
	}
	for (const n of raw.sessionNotes ?? []) {
		const text = typeof n?.text === 'string' ? n.text.trim() : '';
		if (!text || !within(n.createdAt, day)) continue;
		const kind = ['progress', 'question', 'answer'].includes(n.kind) ? n.kind : 'progress';
		trail.push({ at: time(n.createdAt), kind, session: orNull(n.sessionName), taskId: n.taskId ? String(n.taskId) : null, by: null, text });
	}
	trail.sort((a, b) => a.at - b.at);
	// The latest entries are kept when a day has more than the cap.
	for (const t of trail.slice(-LIMITS.trail)) {
		const task = label(taskById.get(t.taskId ?? ''));
		const text = clip(t.text.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n'), LIMITS.trailChars);
		input.sessionTrail.push({ id: id('h', `${t.kind === 'handoff' ? 'Handoff' : `Session ${t.kind}`}${t.session ? `, ${t.session}` : ''}${task ? `, ${task}` : ''}`, text), kind: t.kind, session: t.session, task, taskId: t.taskId, by: t.by, text });
	}

	// R3: list changes, oldest first.
	const active = new Set<string>();
	const audits = (raw.audits ?? []).filter((a) => a && within(a.changedAt, day)).sort((a, b) => time(a.changedAt) - time(b.changedAt));
	for (const a of audits) {
		const c = changeOf(a);
		const by = orNull(a.changedBy);
		if (by && isPerson.has(by.toLowerCase())) active.add(by.toLowerCase());
		if (!c || input.listChanges.length >= LIMITS.listChanges) continue;
		const taskId = String(a.recordId ?? '');
		const task = label(taskById.get(taskId)) ?? orNull(a.newData?.title);
		input.listChanges.push({ id: id('l', `List change by ${by ?? 'unknown'}`, `${c.change}: ${task ?? taskId}${c.detail ? ` (${c.detail})` : ''}`), change: c.change, task, taskId, by, detail: c.detail ? clip(c.detail, 200) : null });
	}

	// R5: each person's open list in order, and the holding titles.
	const ownerOf: Record<string, string | null> = {};
	const byNumber: Record<string, string> = {};
	const noteNumber = (t: any) => {
		if (t.trackingNumber) byNumber[String(t.trackingNumber).toUpperCase()] = idOf(t);
	};
	const hasList = new Set<string>();
	for (const l of raw.lists ?? []) {
		const username = usernames.find((u) => u.toLowerCase() === String(l?.username ?? '').toLowerCase());
		const tasks = (l?.items ?? []).filter(isWork);
		if (!username || !tasks.length || hasList.has(username)) continue;
		hasList.add(username);
		const items: ListLine[] = tasks.slice(0, LIMITS.listItems).map((t: any) => {
			ownerOf[idOf(t)] = username;
			noteNumber(t);
			return {
				taskId: idOf(t),
				number: orNull(t.trackingNumber),
				title: clip(oneLine(t.title), 200),
				status: oneLine(t.listStatus) || 'on_list',
				doneWhen: orNull(t.doneWhen) ? clip(oneLine(t.doneWhen), 300) : null,
				waitingOn: orNull(t.waitingOn),
				waitingReason: orNull(t.waitingReason) ? clip(oneLine(t.waitingReason), 200) : null
			};
		});
		input.lists.push({ username, items });
	}
	for (const t of (raw.holding ?? []).filter(isWork).slice(0, LIMITS.holding)) {
		ownerOf[idOf(t)] = null;
		noteNumber(t);
		input.holding.push({ taskId: idOf(t), number: orNull(t.trackingNumber), title: clip(oneLine(t.title), 200) });
	}

	// R6: people with open items or activity today who sent no end-of-day note.
	for (const s of sessions) for (const u of [s.requestedBy?.username, s.forUser?.username]) if (u && isPerson.has(String(u).toLowerCase())) active.add(String(u).toLowerCase());
	for (const s of input.spikes) if (s.speaker) active.add(s.speaker.toLowerCase());
	input.noNoteFrom = usernames.filter((u) => !reported.has(u.toLowerCase()) && (hasList.has(u) || active.has(u.toLowerCase())));

	return { input, known: { usernames, taskIds: Object.keys(ownerOf), byNumber, ownerOf, sourceIds: sourceLines.map((s) => s.id) }, sourceLines };
}

/** D7: a day with no notes, no handoffs and no list changes is skipped. */
export function isQuietDay(i: DayInput): boolean {
	return !i.eodNotes.length && !i.spikes.length && !i.meetings.length && !i.sessionTrail.length && !i.listChanges.length;
}

const block = (name: string, rows: unknown[]) => `<${name}>\n${rows.map((r) => JSON.stringify(r)).join('\n')}\n</${name}>`;

/** R9: the user message, as labelled blocks. `<spikes>` sits beside `<eod_notes>` so a spike is never read as someone's end-of-day report. */
export function renderInput(i: DayInput): string {
	return [
		`Lab day: ${i.day}`,
		block('eod_notes', i.eodNotes),
		block('spikes', i.spikes),
		block('meetings', i.meetings),
		block('session_trail', i.sessionTrail),
		block('list_changes', i.listChanges),
		block('commits', i.commits),
		block('lists', i.lists),
		block('holding', i.holding),
		block('no_note_from', i.noNoteFrom)
	].join('\n\n');
}

export const byteLength = (s: string) => new TextEncoder().encode(s).length;

/**
 * R8: keep the message under `max` bytes. Transcripts are cut from the longest
 * first (end-of-day notes and spikes, then the session trail); only if that is
 * not enough are the oldest commits and list changes left out. Sets `inputCut`
 * when anything was cut. Returns a copy.
 */
export function capInput(i: DayInput, max = MAX_INPUT_BYTES): DayInput {
	const out: DayInput = JSON.parse(JSON.stringify(i));
	if (byteLength(renderInput(out)) <= max) return out;
	out.inputCut = true;
	const pools: { text: string }[][] = [[...out.eodNotes, ...out.spikes], out.sessionTrail];
	for (const pool of pools) {
		for (let guard = 0; guard < 2000; guard++) {
			const over = byteLength(renderInput(out)) - max;
			if (over <= 0) return out;
			const longest = pool.reduce<{ text: string } | null>((a, b) => (b.text.length > (a?.text.length ?? LIMITS.cutFloor) ? b : a), null);
			if (!longest) break;
			// Take what is needed off the longest, but no more than half of it at a time, so the cut is shared.
			const keep = Math.max(LIMITS.cutFloor, longest.text.length - Math.max(over, 1), Math.floor(longest.text.length / 2));
			longest.text = `${longest.text.slice(0, keep - 1)}…`;
		}
	}
	for (const key of ['commits', 'listChanges', 'sessionTrail', 'holding'] as const) {
		while (out[key].length && byteLength(renderInput(out)) > max) out[key].splice(0, Math.max(1, Math.floor(out[key].length / 4)));
	}
	while (out.lists.some((l) => l.items.length > 5) && byteLength(renderInput(out)) > max) for (const l of out.lists) l.items.splice(Math.max(5, Math.floor(l.items.length / 2)));
	return out;
}

export type DaySummary = {
	headline: string;
	byPerson: { username: string; did: string[]; doing: string[]; blocked: string[]; reported: boolean }[];
	decisions: { text: string; by: string | null; source: string | null }[];
	risks: string[];
};

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * R12: the summary when no model writes it. Counts per person from the list
 * changes (R3) and who sent no note (R6); the open list as it stands for Doing
 * and Blocked. Nothing is interpreted and there are no proposals.
 */
export function fallbackSummary(i: DayInput): DaySummary {
	const noNote = new Set(i.noNoteFrom.map((u) => u.toLowerCase()));
	const names = new Set<string>([...i.lists.map((l) => l.username), ...i.noNoteFrom, ...(i.eodNotes.map((n) => n.speaker).filter(Boolean) as string[])]);
	const changes = new Map<string, Record<string, number>>();
	for (const c of i.listChanges) {
		if (!c.by) continue;
		const row = changes.get(c.by.toLowerCase()) ?? {};
		row[c.change] = (row[c.change] ?? 0) + 1;
		changes.set(c.by.toLowerCase(), row);
	}
	const byPerson = [...names].map((username) => {
		const n = changes.get(username.toLowerCase()) ?? {};
		const did: string[] = [];
		if (n.done) did.push(`${plural(n.done, 'task')} marked done`);
		if (n.created) did.push(`${plural(n.created, 'task')} created`);
		if (n.dropped) did.push(`${plural(n.dropped, 'task')} dropped`);
		if (n.reassigned || n.moved_to_holding) did.push(`${plural((n.reassigned ?? 0) + (n.moved_to_holding ?? 0), 'task')} reassigned`);
		if (n.set_waiting) did.push(`${plural(n.set_waiting, 'task')} set waiting`);
		const list = i.lists.find((l) => l.username === username)?.items ?? [];
		return {
			username,
			did,
			doing: list.filter((t) => t.status === 'doing').slice(0, 8).map((t) => `${t.number ? `${t.number} ` : ''}${t.title}`),
			blocked: list.filter((t) => t.status === 'waiting').slice(0, 8).map((t) => `${t.number ? `${t.number} ` : ''}${t.title}${t.waitingOn ? ` (waiting on ${t.waitingOn})` : ''}`),
			reported: !noNote.has(username.toLowerCase())
		};
	});
	const done = i.listChanges.filter((c) => c.change === 'done').length;
	const headline = `${plural(i.eodNotes.length, 'end-of-day note')}, ${plural(done, 'task')} marked done, ${plural(i.listChanges.length, 'list change')}. No summary was written.`;
	return { headline, byPerson, decisions: i.meetings.flatMap((m) => m.decisions.map((text) => ({ text, by: null, source: m.id }))).slice(0, 30), risks: [] };
}

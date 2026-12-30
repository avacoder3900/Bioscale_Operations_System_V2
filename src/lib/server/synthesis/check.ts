/**
 * Nightly synthesis (hub PRD 18 R10): the checks on what the model returns, and
 * on what a reviewer types into Edit. Pure. Nothing the model names is trusted:
 * a proposal about a username or task id that was not in the input is dropped
 * and counted, text is cut to its limit, and there are at most 60 proposals.
 */
import { PROPOSAL_TYPES, type ProposalType } from './prompt.js';
import type { DaySummary, Known } from './gather.js';

export const CHECK_LIMITS = {
	proposals: 60,
	headline: 300,
	line: 240,
	lines: 8,
	people: 40,
	decisions: 30,
	risks: 20,
	reason: 300,
	title: 120,
	description: 1000,
	doneWhen: 300,
	waitingOn: 120,
	missing: 300,
	order: 10,
	sources: 8
};

export type ProposalPayload = { title?: string; description?: string; doneWhen?: string; waitingOn?: string; order?: string[]; missing?: string; username?: string | null };
export interface Proposal {
	id: string;
	type: ProposalType;
	taskId: string | null;
	username: string | null;
	payload: ProposalPayload;
	reason: string;
	sources: string[];
	decision: 'pending' | 'accepted' | 'rejected';
	editedPayload?: ProposalPayload | null;
	appliedAt?: Date | string | null;
	applyError?: string | null;
}

export class MalformedSynthesis extends Error {}

const text = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const body = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\r\n?/g, '\n').trim().slice(0, max) : '');
const list = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const lines = (v: unknown) => list(v).map((s) => text(s, CHECK_LIMITS.line)).filter(Boolean).slice(0, CHECK_LIMITS.lines);

/** Which proposal types are about an existing task. */
const NEEDS_TASK: ProposalType[] = ['mark_done', 'follow_up', 'assign', 'move_to_holding', 'set_waiting', 'needs_detail'];

function resolver(known: Known) {
	const users = new Map(known.usernames.map((u) => [u.toLowerCase(), u]));
	const tasks = new Set(known.taskIds);
	return {
		user: (v: unknown) => users.get(text(v, 100).toLowerCase()) ?? null,
		/** A task id as given, or the id behind a TASK number. */
		task: (v: unknown) => {
			const s = text(v, 100);
			if (tasks.has(s)) return s;
			const viaNumber = known.byNumber[s.toUpperCase()];
			return viaNumber && tasks.has(viaNumber) ? viaNumber : null;
		}
	};
}

/**
 * Coerce the model's answer into a summary and proposals. Throws
 * MalformedSynthesis when the answer is not the object asked for (the caller
 * retries once, then falls back).
 */
export function checkSynthesis(raw: unknown, known: Known): { summary: DaySummary; proposals: Proposal[]; dropped: number } {
	const r = raw as any;
	if (!r || typeof r !== 'object' || Array.isArray(r) || typeof r.headline !== 'string' || !Array.isArray(r.proposals) || !Array.isArray(r.byPerson)) {
		throw new MalformedSynthesis('The answer is not the object the schema describes.');
	}
	const { user, task } = resolver(known);
	const sourceIds = new Set(known.sourceIds);
	const sources = (v: unknown) => [...new Set(list(v).filter((s): s is string => typeof s === 'string' && sourceIds.has(s)))].slice(0, CHECK_LIMITS.sources);

	const seen = new Set<string>();
	const summary: DaySummary = {
		headline: text(r.headline, CHECK_LIMITS.headline),
		byPerson: list(r.byPerson)
			.map((p) => ({ username: user(p?.username), did: lines(p?.did), doing: lines(p?.doing), blocked: lines(p?.blocked), reported: p?.reported !== false }))
			.filter((p): p is DaySummary['byPerson'][number] => !!p.username && !seen.has(p.username) && !!seen.add(p.username))
			.slice(0, CHECK_LIMITS.people),
		decisions: list(r.decisions)
			.map((d) => ({ text: text(d?.text, 400), by: user(d?.by), source: sourceIds.has(d?.source) ? (d.source as string) : null }))
			.filter((d) => d.text)
			.slice(0, CHECK_LIMITS.decisions),
		risks: list(r.risks).map((s) => text(s, 400)).filter(Boolean).slice(0, CHECK_LIMITS.risks)
	};

	let dropped = 0;
	const proposals: Proposal[] = [];
	for (const p of list(r.proposals)) {
		const type = (PROPOSAL_TYPES as readonly string[]).includes(p?.type) ? (p.type as ProposalType) : null;
		const givenUser = text(p?.username, 100);
		const username = user(givenUser);
		const taskId = task(p?.taskId);
		const payload: ProposalPayload = {};
		let ok = !!type && !(givenUser && !username);
		if (ok && NEEDS_TASK.includes(type!) && !taskId) ok = false;
		if (ok) {
			switch (type) {
				case 'follow_up':
					payload.title = text(p.title, CHECK_LIMITS.title);
					if (body(p.description, 1)) payload.description = body(p.description, CHECK_LIMITS.description);
					ok = !!payload.title;
					break;
				case 'add_task':
					payload.title = text(p.title, CHECK_LIMITS.title);
					if (body(p.description, 1)) payload.description = body(p.description, CHECK_LIMITS.description);
					if (text(p.doneWhen, 1)) payload.doneWhen = text(p.doneWhen, CHECK_LIMITS.doneWhen);
					ok = !!payload.title;
					break;
				case 'assign':
					ok = !!username && known.ownerOf[taskId!] !== username;
					break;
				case 'move_to_holding':
					ok = known.ownerOf[taskId!] != null;
					break;
				case 'set_waiting':
					payload.waitingOn = text(p.waitingOn, CHECK_LIMITS.waitingOn);
					ok = !!payload.waitingOn;
					break;
				case 'reorder': {
					// Only that person's own open items, in the order given.
					const order = [...new Set(list(p.order).map(task).filter((t): t is string => !!t && known.ownerOf[t] === username))].slice(0, CHECK_LIMITS.order);
					payload.order = order;
					ok = !!username && order.length > 0;
					break;
				}
				case 'needs_detail':
					payload.missing = text(p.missing, CHECK_LIMITS.missing);
					ok = !!payload.missing;
					break;
			}
		}
		if (!ok || proposals.length >= CHECK_LIMITS.proposals) {
			dropped++;
			continue;
		}
		proposals.push({
			id: `p${proposals.length + 1}`,
			type: type!,
			taskId: NEEDS_TASK.includes(type!) ? taskId : null,
			username: type === 'assign' || type === 'reorder' || type === 'add_task' ? username : null,
			payload,
			reason: text(p.reason, CHECK_LIMITS.reason),
			sources: sources(p.sources),
			decision: 'pending'
		});
	}
	return { summary, proposals, dropped };
}

/** The fields a reviewer may change on each type (R19: short line, description, done-when, owner, order). */
export const EDITABLE: Record<ProposalType, (keyof ProposalPayload)[]> = {
	mark_done: [],
	follow_up: ['title', 'description'],
	add_task: ['title', 'description', 'doneWhen', 'username'],
	assign: ['username'],
	move_to_holding: [],
	set_waiting: ['waitingOn'],
	reorder: ['order'],
	needs_detail: ['title', 'description']
};

/**
 * A reviewer's edit, cut to the fields its type allows. Returns null when
 * nothing usable was sent, and an error string when an owner or task is not
 * one the list knows.
 */
export function checkEdit(type: ProposalType, raw: unknown, known: Pick<Known, 'usernames' | 'taskIds'>): { payload: ProposalPayload | null } | { error: string } {
	if (raw == null) return { payload: null };
	if (typeof raw !== 'object' || Array.isArray(raw)) return { error: 'Send the edit as an object.' };
	const r = raw as Record<string, unknown>;
	const out: ProposalPayload = {};
	for (const key of EDITABLE[type]) {
		if (r[key] === undefined) continue;
		if (key === 'username') {
			const given = text(r.username, 100);
			if (!given) {
				if (type === 'assign') return { error: 'Pick a person.' };
				out.username = null; // add_task: no owner = holding
				continue;
			}
			const hit = known.usernames.find((u) => u.toLowerCase() === given.toLowerCase());
			if (!hit) return { error: `"${given}" is not an active person.` };
			out.username = hit;
		} else if (key === 'order') {
			const ids = [...new Set(list(r.order).filter((x): x is string => typeof x === 'string' && known.taskIds.includes(x)))].slice(0, CHECK_LIMITS.order);
			if (!ids.length) return { error: 'The order needs at least one open item.' };
			out.order = ids;
		} else if (key === 'description') {
			out.description = body(r.description, CHECK_LIMITS.description);
		} else {
			const v = text(r[key], CHECK_LIMITS[key]);
			if (!v && (key === 'title' || key === 'waitingOn') && type !== 'needs_detail') return { error: key === 'title' ? 'The short line cannot be empty.' : 'Say what it is waiting on.' };
			out[key] = v;
		}
	}
	return { payload: Object.keys(out).length ? out : null };
}

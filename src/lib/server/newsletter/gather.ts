/**
 * Weekly newsletter (hub PRD 14 §7): turning the week's records into the
 * material an issue is written from, and the plain listing used when no model
 * writes it. Pure — no database, no model call. Tested in gather.test.ts.
 *
 * Inputs are lean documents from voice_memos, planning_documents and
 * kanban_tasks only. Each item that goes in gets a source reference ("S1") so
 * the issue can link back to where a statement came from.
 */
import { addDays, labDay, mondayOf } from '../voice-memos/checkin.js';
import { deriveListStatus } from '../../shared/list-status.js';

export type SourceKind = 'eod' | 'meeting' | 'plan' | 'task' | 'experiment';
export interface Source {
	ref: string;
	kind: SourceKind;
	id: string;
	label: string;
	href: string;
}

export interface Material {
	week: string; // Monday
	weekEnd: string; // Sunday
	eodNotes: { ref: string; speaker: string | null; day: string; text: string }[];
	plans: { ref: string; title: string; context: string | null; goal: string | null; deliverable: string | null; steps: string[]; by: string | null; day: string }[];
	decisions: { ref: string; text: string; meeting: string; day: string }[];
	openQuestions: { ref: string; text: string; meeting: string }[];
	doneTasks: { ref: string; title: string; description: string | null; doneWhen: string | null; owner: string | null; project: string | null; day: string }[];
	experiments: { ref: string; name: string; notes: number; speakers: string[]; text: string }[];
	experimentTasks: { ref: string; title: string; description: string | null; owner: string | null }[];
	comingUp: { ref: string; title: string; owner: string | null; dueDate: string }[];
	/** Hub PRD 18 R24: the week's nightly summaries (headline and decisions), oldest first. A source block for the writer only: no source reference, not in the plain listing. */
	/** Hub PRD 25 R23: the median of actual over estimate for the tasks finished this week that had both. Absent when none had. */
	sizeAccuracy?: { ratio: number; count: number };
	dailySummaries: { day: string; headline: string; decisions: string[]; byGoal?: { goal: string; moved: string[]; next: string[]; blocked: string[] }[] }[];
	sources: Source[];
}

export interface RawInput {
	memos: any[];
	plans: any[];
	/** Tasks finished around the week (the function keeps the ones inside it). */
	doneTasks: any[];
	/** Open tasks: used for "Coming Up" (due soon) and the experiment in progress. */
	openTasks: any[];
	/** daily_syntheses rows of the week (hub PRD 18 R24; PRD 25 R13 adds byGoal): { day, summary: { headline, decisions[{ text }], byGoal[{ number, title, moved, next, blocked }] } }. Optional. */
	dailySummaries?: any[];
}

/** How much of one note is kept, and how many items of each kind. */
export const LIMITS = { noteChars: 2500, eodNotes: 40, plans: 20, decisions: 40, openQuestions: 20, doneTasks: 60, comingUp: 15, comingUpDays: 14 };

const oneLine = (s: unknown) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '');
const clip = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, max).replace(/\s+\S*$/, '')}…`);
const orNull = (s: unknown) => oneLine(s) || null;
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map(oneLine).filter(Boolean) : []);
const dayOf = (d: unknown): string | null => {
	if (!d) return null;
	const t = new Date(d as any);
	return isNaN(t.getTime()) ? null : labDay(t);
};

/** Monday and Sunday of the week that holds `day` (lab time, Monday to Sunday). */
export function weekRange(day: string): { week: string; weekEnd: string } {
	const week = mondayOf(day);
	return { week, weekEnd: addDays(week, 6) };
}

export const EXPERIMENT_WORDS = /\bexperiment\b|\bexp[-\s]?\d+/i;

/** Where a source opens. TODO(PRD 14 package C): link a meeting to its own page once /list/voice has one. */
export function hrefFor(kind: SourceKind, id: string, speaker?: string | null): string {
	if (kind === 'task') return `/list/item/${encodeURIComponent(id)}`;
	if (kind === 'plan') return `/list/plans/${encodeURIComponent(id)}`;
	if ((kind === 'eod' || kind === 'experiment') && speaker) return `/list/voice/journal?who=${encodeURIComponent(speaker)}`;
	return '/list/voice';
}

/**
 * Sort the week's records into the material for one issue. `day` is any day in
 * the week wanted. Deleted notes, draft and superseded plans, routine items and
 * review items are left out. Meeting decisions are read from `parts.decisions`
 * when a meeting has them and skipped when it does not.
 */
export function buildMaterial(day: string, raw: RawInput): Material {
	const { week, weekEnd } = weekRange(day);
	const inWeek = (d: string | null): d is string => !!d && d >= week && d <= weekEnd;
	const sources: Source[] = [];
	const add = (kind: SourceKind, id: string, label: string, speaker?: string | null) => {
		const ref = `S${sources.length + 1}`;
		sources.push({ ref, kind, id: String(id), label: clip(oneLine(label) || kind, 120), href: hrefFor(kind, String(id), speaker) });
		return ref;
	};
	const m: Material = { week, weekEnd, eodNotes: [], plans: [], decisions: [], openQuestions: [], doneTasks: [], experiments: [], experimentTasks: [], comingUp: [], dailySummaries: [], sources };

	for (const d of [...(raw.dailySummaries ?? [])].filter((x) => x && inWeek(x.day)).sort((a, b) => String(a.day).localeCompare(String(b.day))).slice(0, 7)) {
		const headline = clip(oneLine(d.summary?.headline), 400);
		const decisions = (Array.isArray(d.summary?.decisions) ? d.summary.decisions : []).map((x: any) => clip(oneLine(x?.text), 400)).filter(Boolean).slice(0, 20);
		// Hub PRD 25 R13: what moved under each goal that day. Left out when the day has none, so a week with no goals reads as before.
		const lines = (v: unknown) => (Array.isArray(v) ? v : []).map((x) => clip(oneLine(x), 240)).filter(Boolean).slice(0, 8);
		const byGoal = (Array.isArray(d.summary?.byGoal) ? d.summary.byGoal : [])
			.map((g: any) => ({ goal: clip(`${oneLine(g?.number)} ${oneLine(g?.title)}`.trim(), 140), moved: lines(g?.moved), next: lines(g?.next), blocked: lines(g?.blocked) }))
			.filter((g: any) => g.goal && (g.moved.length || g.next.length || g.blocked.length))
			.slice(0, 20);
		if (headline || decisions.length || byGoal.length) m.dailySummaries.push({ day: d.day, headline, decisions, ...(byGoal.length ? { byGoal } : {}) });
	}

	const memos = (raw.memos ?? [])
		.filter((x) => x && !x.sourceDeletedAt && inWeek(dayOf(x.recordedAt)))
		.sort((a, b) => +new Date(a.recordedAt) - +new Date(b.recordedAt));
	const byExperiment = new Map<string, any[]>();

	for (const memo of memos) {
		const d = dayOf(memo.recordedAt)!;
		const speaker = memo.needsPerson ? null : (memo.speaker?.username ?? null);
		const text = oneLine(memo.transcript);
		if (memo.kind === 'eod') {
			if (!text || m.eodNotes.length >= LIMITS.eodNotes) continue;
			const ref = add('eod', memo._id, `End-of-day note, ${speaker ?? 'no person named'}, ${d}`, speaker);
			m.eodNotes.push({ ref, speaker, day: d, text: clip(text, LIMITS.noteChars) });
		} else if (memo.kind === 'meeting') {
			const decisions = strings(memo.parts?.decisions);
			const questions = strings(memo.parts?.openQuestions);
			if (!decisions.length && !questions.length) continue;
			const meeting = oneLine(memo.restTitle) || oneLine(memo.title) || `Meeting ${d}`;
			const ref = add('meeting', memo._id, `Meeting: ${meeting}, ${d}`, speaker);
			for (const t of decisions) if (m.decisions.length < LIMITS.decisions) m.decisions.push({ ref, text: clip(t, 400), meeting, day: d });
			for (const t of questions) if (m.openQuestions.length < LIMITS.openQuestions) m.openQuestions.push({ ref, text: clip(t, 400), meeting });
		} else if (memo.kind === 'experiment') {
			const name = oneLine(memo.experimentRef) || 'unnamed';
			byExperiment.set(name, [...(byExperiment.get(name) ?? []), memo]);
		}
	}

	// The experiment with the most notes this week comes first; ties go to the latest note.
	const ranked = [...byExperiment.entries()].sort(
		(a, b) => b[1].length - a[1].length || +new Date(b[1].at(-1).recordedAt) - +new Date(a[1].at(-1).recordedAt)
	);
	for (const [name, notes] of ranked.slice(0, 5)) {
		const last = notes.at(-1);
		const speakers = [...new Set(notes.map((n) => n.speaker?.username).filter(Boolean))] as string[];
		const ref = add('experiment', last._id, `Experiment ${name}: ${notes.length} ${notes.length === 1 ? 'note' : 'notes'}`, speakers[0]);
		m.experiments.push({ ref, name, notes: notes.length, speakers, text: clip(notes.map((n) => oneLine(n.transcript)).filter(Boolean).join(' '), LIMITS.noteChars) });
	}

	const plans = (raw.plans ?? [])
		.filter((p) => p && p.status === 'active' && inWeek(dayOf(p.finalizedAt ?? p.createdAt)))
		.sort((a, b) => +new Date(a.finalizedAt ?? a.createdAt) - +new Date(b.finalizedAt ?? b.createdAt));
	for (const p of plans.slice(0, LIMITS.plans)) {
		const title = oneLine(p.title) || 'Untitled plan';
		const ref = add('plan', p._id, `Plan: ${title}${p.version ? ` (${oneLine(p.version)})` : ''}`);
		m.plans.push({
			ref,
			title,
			context: orNull(p.context),
			goal: orNull(p.goal),
			deliverable: orNull(p.deliverable),
			steps: Array.isArray(p.steps) ? p.steps.map((s: any) => oneLine(s?.title)).filter(Boolean).slice(0, 20) : [],
			by: orNull(typeof p.finalizedBy === 'string' ? p.finalizedBy : p.finalizedBy?.username) ?? orNull(p.authoredBy),
			day: dayOf(p.finalizedAt ?? p.createdAt)!
		});
	}

	const label = (t: any) => `${t.trackingNumber ? `${t.trackingNumber} ` : ''}${oneLine(t.title)}`;
	const isPlainItem = (t: any) => t && oneLine(t.title) && !t.routine?.scheduleId && !t.review;

	const done = (raw.doneTasks ?? [])
		.filter((t) => isPlainItem(t) && deriveListStatus(t) === 'done' && inWeek(dayOf(t.completedDate ?? t.statusChangedAt)))
		.sort((a, b) => +new Date(a.completedDate ?? a.statusChangedAt) - +new Date(b.completedDate ?? b.statusChangedAt));
	// Hub PRD 25 R23: team size accuracy this week, over every finished task that had an estimate and an actual.
	const pos = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
	const ratios = done.filter((t: any) => pos(t.estimateDays) && pos(t.actualDays)).map((t: any) => t.actualDays / t.estimateDays).sort((a: number, b: number) => a - b);
	if (ratios.length) {
		const mid = Math.floor(ratios.length / 2);
		m.sizeAccuracy = { ratio: Math.round((ratios.length % 2 ? ratios[mid] : (ratios[mid - 1] + ratios[mid]) / 2) * 100) / 100, count: ratios.length };
	}
	for (const t of done.slice(0, LIMITS.doneTasks)) {
		const ref = add('task', t._id, label(t));
		m.doneTasks.push({
			ref,
			title: oneLine(t.title),
			description: orNull(t.description) ? clip(oneLine(t.description), 400) : null,
			doneWhen: orNull(t.dor?.deliverable),
			owner: t.assignee?.username ?? null,
			project: orNull(t.project),
			day: dayOf(t.completedDate ?? t.statusChangedAt)!
		});
	}

	const open = (raw.openTasks ?? []).filter((t) => {
		const s = isPlainItem(t) ? deriveListStatus(t) : 'done';
		return s !== 'done' && s !== 'dropped';
	});

	const horizon = addDays(weekEnd, LIMITS.comingUpDays);
	const due = open
		.map((t) => ({ t, due: t.dueDate ? new Date(t.dueDate).toISOString().slice(0, 10) : null }))
		.filter((x): x is { t: any; due: string } => !!x.due && x.due >= week && x.due <= horizon)
		.sort((a, b) => a.due.localeCompare(b.due));
	for (const { t, due: dueDate } of due.slice(0, LIMITS.comingUp)) {
		m.comingUp.push({ ref: add('task', t._id, label(t)), title: oneLine(t.title), owner: t.assignee?.username ?? null, dueDate });
	}

	// Experiment in progress: only looked at when no experiment note was recorded.
	if (!m.experiments.length) {
		const running = open
			.filter((t) => deriveListStatus(t) === 'doing' && (EXPERIMENT_WORDS.test(oneLine(t.title)) || (t.tags ?? []).some((g: string) => EXPERIMENT_WORDS.test(String(g)))))
			.sort((a, b) => (b.listPriority ?? -1) - (a.listPriority ?? -1));
		for (const t of running.slice(0, 3)) {
			const known = sources.find((s) => s.kind === 'task' && s.id === String(t._id));
			m.experimentTasks.push({
				ref: known?.ref ?? add('task', t._id, label(t)),
				title: oneLine(t.title),
				description: orNull(t.description) ? clip(oneLine(t.description), 400) : null,
				owner: t.assignee?.username ?? null
			});
		}
	}
	return m;
}

export function isEmpty(m: Material): boolean {
	return !m.eodNotes.length && !m.plans.length && !m.decisions.length && !m.doneTasks.length && !m.experiments.length;
}

export function counts(m: Material) {
	return {
		eodNotes: m.eodNotes.length,
		plans: m.plans.length,
		decisions: m.decisions.length,
		openQuestions: m.openQuestions.length,
		doneTasks: m.doneTasks.length,
		experiments: m.experiments.length,
		comingUp: m.comingUp.length
	};
}

const fmtDay = (day: string, opts: Intl.DateTimeFormatOptions) => new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', ...opts });
export const issueTitle = (week: string) => `Week of ${fmtDay(week, { month: 'long', day: 'numeric', year: 'numeric' })}`;
const shortDay = (day: string) => fmtDay(day, { weekday: 'short', month: 'short', day: 'numeric' });

/** Text that is safe inside one markdown bullet: no line breaks, no link brackets. */
export const mdText = (s: string) => oneLine(s).replace(/[[\]]/g, '');
/** The same, ending in a full stop when it has no end mark of its own. */
const mdSentence = (s: string) => mdText(s).replace(/([^.!?…])$/, '$1.');

/** "([label](href), [label](href))" for the refs that exist; '' when none do. */
export function sourceLinks(refs: string[], sources: Source[]): string {
	const seen = new Set<string>();
	const links: string[] = [];
	for (const r of refs) {
		const s = sources.find((x) => x.ref === r);
		if (!s || seen.has(s.ref)) continue;
		seen.add(s.ref);
		links.push(`[${mdText(s.label)}](${s.href})`);
	}
	return links.length ? ` (${links.join(', ')})` : '';
}

export const HEADINGS = { changed: 'What Changed', experiment: 'Top Experiment Right Now', decisions: 'Decisions', comingUp: 'Coming Up' } as const;

/**
 * The issue when no model writes it: the week's raw items under the four
 * headings, each with its link. Nothing is summarised and no reason or effect
 * is made up — the person who edits the draft adds those.
 */
export function fallbackMarkdown(m: Material, why?: string | null): string {
	const src = (ref: string) => sourceLinks([ref], m.sources);
	const who = (u: string | null) => (u ? `, ${u}` : '');
	const out: string[] = [];
	out.push(
		`This draft lists the week's records as they are${why ? ` (${mdText(why)})` : ''}. For each change, add one sentence on why it happened and say what else it affects and who should care.`,
		''
	);

	out.push(`## ${HEADINGS.changed}`, '');
	if (!m.doneTasks.length && !m.plans.length && !m.eodNotes.length) out.push('Nothing was recorded this week.', '');
	if (m.doneTasks.length) {
		out.push('### Finished Tasks', '');
		for (const t of m.doneTasks) out.push(`- **${mdText(t.title)}**${who(t.owner)}, ${shortDay(t.day)}.${t.description ? ` ${mdSentence(t.description)}` : ''}${src(t.ref)}`);
		out.push('');
	}
	if (m.plans.length) {
		out.push('### Plans Finalized', '');
		for (const p of m.plans) {
			const about = p.goal ?? p.context;
			out.push(`- **${mdText(p.title)}**${who(p.by)}, ${shortDay(p.day)}.${about ? ` ${mdSentence(about)}` : ''}${p.steps.length ? ` Steps: ${p.steps.map(mdText).join('; ')}.` : ''}${src(p.ref)}`);
		}
		out.push('');
	}
	if (m.eodNotes.length) {
		out.push('### End-of-Day Notes', '');
		for (const n of m.eodNotes) out.push(`- **${n.speaker ?? 'No person named'}, ${shortDay(n.day)}:** ${mdText(clip(n.text, 600))}${src(n.ref)}`);
		out.push('');
	}

	out.push(`## ${HEADINGS.experiment}`, '');
	if (m.experiments.length) {
		const top = m.experiments[0];
		out.push(`**Experiment ${mdText(top.name)}**: ${top.notes} ${top.notes === 1 ? 'note' : 'notes'} this week${top.speakers.length ? ` from ${top.speakers.join(', ')}` : ''}.${src(top.ref)}`, '');
		if (top.text) out.push(mdText(clip(top.text, 600)), '');
		if (m.experiments.length > 1) out.push(`Also noted: ${m.experiments.slice(1).map((e) => `experiment ${mdText(e.name)} (${e.notes})`).join(', ')}.`, '');
	} else if (m.experimentTasks.length) {
		for (const t of m.experimentTasks) out.push(`- **${mdText(t.title)}**${who(t.owner)}, in progress.${t.description ? ` ${mdSentence(t.description)}` : ''}${src(t.ref)}`);
		out.push('');
	} else out.push('No experiment was named in this week\'s notes.', '');

	out.push(`## ${HEADINGS.decisions}`, '');
	if (m.decisions.length) {
		for (const d of m.decisions) out.push(`- ${mdText(d.text)}${src(d.ref)}`);
		out.push('');
	} else out.push('No meeting decisions were recorded this week.', '');

	out.push(`## ${HEADINGS.comingUp}`, '');
	if (m.comingUp.length || m.openQuestions.length) {
		for (const t of m.comingUp) out.push(`- **${mdText(t.title)}**${who(t.owner)}, due ${shortDay(t.dueDate)}.${src(t.ref)}`);
		for (const q of m.openQuestions) out.push(`- Open question: ${mdText(q.text)}${src(q.ref)}`);
		out.push('');
	} else out.push('Nothing with a due date in the next two weeks.', '');

	return out.join('\n').trimEnd() + '\n';
}

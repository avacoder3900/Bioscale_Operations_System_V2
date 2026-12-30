/**
 * Draft plans (hub PRD 14 §4, Package C): the pure parts. Cleaning what a
 * person or the meeting parser sends, rendering a plan to the markdown that is
 * frozen at Finalize, and "Ask what's missing" — the gaps in a draft as plain
 * questions, worked out with the task standard's own checks (no LLM).
 *
 * No database and no SvelteKit imports.
 */
import { checkTask, titleProblems, type MissingKind } from '$lib/server/list/task-standard';

export const PLAN_TITLE_MAX = 160;
export const PLAN_TEXT_MAX = 4000;
export const STEP_TITLE_MAX = 200;
export const STEP_TEXT_MAX = 2000;
export const PLAN_MAX_STEPS = 40;

export interface PlanStep {
	title: string;
	description: string;
	doneWhen: string;
	/** Username of the person who does the step; null = Holding. */
	ownerUsername: string | null;
	/** The list item the step became at Finalize. */
	taskId?: string | null;
}

export interface PlanFields {
	title: string;
	context: string;
	goal: string;
	deliverable: string;
	steps: PlanStep[];
}

const line = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const block = (v: unknown, max: number): string =>
	typeof v === 'string'
		? v
				.replace(/\r\n?/g, '\n')
				.replace(/[ \t]*\n[ \t]*/g, '\n')
				.replace(/\n{3,}/g, '\n\n')
				.trim()
				.slice(0, max)
		: '';

/**
 * Steps as stored: text trimmed and capped, owners checked against the known
 * usernames (an unknown name becomes Holding, never a guess), rows with nothing
 * in them dropped. `usernames` undefined = keep any name (used before the team
 * is known).
 */
export function cleanSteps(raw: unknown, usernames?: readonly string[]): PlanStep[] {
	const known = usernames ? new Map(usernames.map((u) => [u.toLowerCase(), u])) : null;
	const out: PlanStep[] = [];
	for (const s of Array.isArray(raw) ? raw : []) {
		if (!s || typeof s !== 'object') continue;
		const r = s as Record<string, unknown>;
		const title = line(r.title, STEP_TITLE_MAX);
		const description = block(r.description, STEP_TEXT_MAX);
		const doneWhen = line(r.doneWhen, STEP_TEXT_MAX);
		const ownerRaw = line(r.ownerUsername ?? r.owner, 80);
		const owner = !ownerRaw || ownerRaw.toLowerCase() === 'holding' ? null : known ? (known.get(ownerRaw.toLowerCase()) ?? null) : ownerRaw;
		if (!title && !description && !doneWhen) continue;
		out.push({ title, description, doneWhen, ownerUsername: owner, ...(typeof r.taskId === 'string' && r.taskId ? { taskId: r.taskId } : {}) });
		if (out.length >= PLAN_MAX_STEPS) break;
	}
	return out;
}

/** The editable fields of a plan, cleaned. Missing parts come back empty, never invented. */
export function cleanPlanFields(raw: unknown, usernames?: readonly string[]): PlanFields {
	const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
	return {
		title: line(r.title, PLAN_TITLE_MAX),
		context: block(r.context, PLAN_TEXT_MAX),
		goal: block(r.goal, PLAN_TEXT_MAX),
		deliverable: block(r.deliverable, PLAN_TEXT_MAX),
		steps: cleanSteps(r.steps, usernames)
	};
}

/**
 * The plan as markdown. A draft's `content` is this text, re-rendered on every
 * save; Finalize renders it one last time and it is never edited again.
 */
export function renderPlanMarkdown(p: Partial<PlanFields> & { meeting?: string | null }): string {
	const out: string[] = [`# ${p.title?.trim() || 'Untitled plan'}`];
	if (p.meeting) out.push(`From the meeting: ${p.meeting}`);
	const section = (heading: string, text?: string) => {
		if (text?.trim()) out.push(`## ${heading}`, text.trim());
	};
	section('Context', p.context);
	section('Goal', p.goal);
	section('Deliverable', p.deliverable);
	const steps = p.steps ?? [];
	if (steps.length) {
		out.push('## Steps');
		out.push(
			steps
				.map((s, i) => {
					const lines = [`${i + 1}. **${s.title || 'Untitled step'}**${s.ownerUsername ? ` (${s.ownerUsername})` : ''}`];
					if (s.description) lines.push(`   ${s.description.replace(/\n+/g, '\n   ')}`);
					if (s.doneWhen) lines.push(`   Done when: ${s.doneWhen}`);
					return lines.join('\n');
				})
				.join('\n')
		);
	}
	return out.join('\n\n') + '\n';
}

export interface PlanGap {
	/** 'plan' for the plan's own fields; a step's place (0-based) otherwise. */
	step: number | null;
	field: 'title' | 'context' | 'goal' | 'deliverable' | 'steps' | 'step_title' | 'description' | 'done_when' | 'owner';
	question: string;
}

const STEP_QUESTION: Record<MissingKind, (n: number, s: PlanStep) => { field: PlanGap['field']; question: string } | null> = {
	clear_title: (n, s) =>
		s.title
			? { field: 'step_title', question: `Step ${n}: the short line “${s.title}” ${titleProblems(s.title).join(', ')}. What is a clearer one?` }
			: { field: 'step_title', question: `Step ${n} has no short line. What is the step, in 3 to 9 words?` },
	description: (n) => ({ field: 'description', question: `Step ${n}: why does this step exist, and what does a teammate need to start?` }),
	done_when: (n) => ({ field: 'done_when', question: `Step ${n}: how would a second person check that it is done?` }),
	steps: () => null
};

/**
 * "Ask what's missing" (PRD 14 C3): the gaps in a draft, as questions a person
 * can answer. Steps are checked with the task standard (checkTask), since each
 * one becomes a list item at Finalize.
 */
export function planGaps(p: Partial<PlanFields>): PlanGap[] {
	const gaps: PlanGap[] = [];
	if (!p.title?.trim()) gaps.push({ step: null, field: 'title', question: 'What is this plan called?' });
	if (!p.goal?.trim()) gaps.push({ step: null, field: 'goal', question: 'What is the goal: what should be true when this plan has worked?' });
	if (!p.deliverable?.trim()) gaps.push({ step: null, field: 'deliverable', question: 'What will exist when this plan is finished, that someone could look at?' });
	const steps = p.steps ?? [];
	if (!steps.length) gaps.push({ step: null, field: 'steps', question: 'What are the steps toward the goal?' });
	steps.forEach((s, i) => {
		const n = i + 1;
		for (const kind of checkTask({ title: s.title, description: s.description, doneWhen: s.doneWhen }).missing) {
			const q = STEP_QUESTION[kind](n, s);
			if (q) gaps.push({ step: i, ...q });
		}
		if (!s.ownerUsername) gaps.push({ step: i, field: 'owner', question: `Step ${n}: who does it? With no owner it goes to Holding.` });
	});
	return gaps;
}

/** Why a draft cannot be finalized yet; empty when it can. Gaps do not block (PRD 14 D4): only what would make no sense as a plan. */
export function finalizeProblems(p: Partial<PlanFields>): string[] {
	const out: string[] = [];
	if (!p.title?.trim()) out.push('Give the plan a title.');
	const steps = p.steps ?? [];
	if (!steps.length) out.push('Add at least one step.');
	steps.forEach((s, i) => {
		if (!s.title.trim()) out.push(`Step ${i + 1} needs a short line.`);
	});
	return out;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
/** Two titles that differ only in case and punctuation are the same plan. */
export const sameTitle = (a: string, b: string) => norm(a) === norm(b);

/**
 * Who reviews a draft plan (PRD 14 C4): the configured reviewer
 * (hub_settings.planReviewer), else the speaker's manager when one is known,
 * else Jacob. Usernames are matched without regard to case; a name that is not
 * an active person is skipped. null = nobody to give it to.
 */
export function pickReviewer<P extends { _id: string; username: string }>(
	people: readonly P[],
	opts: { configured?: string | null; managerUsername?: string | null; fallback?: string } = {}
): P | null {
	const find = (name?: string | null) => (name?.trim() ? (people.find((p) => p.username.toLowerCase() === name.trim().toLowerCase()) ?? null) : null);
	return find(opts.configured) ?? find(opts.managerUsername) ?? find(opts.fallback ?? 'jacob');
}

/** "3 days" — how long a draft has been waiting for its reviewer. */
export function ageDays(since: Date | string | null | undefined, now: Date = new Date()): number {
	if (!since) return 0;
	const ms = now.getTime() - new Date(since).getTime();
	return ms > 0 ? Math.floor(ms / 86_400_000) : 0;
}

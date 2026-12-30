/**
 * Goals (hub PRD 22–25). Client-safe: no server imports.
 *
 * This file is the contract between the goals service, its API routes, the pages
 * and the nightly synthesis. Change it only together with the PRDs.
 *
 * A goal is short and explicit ("Build wax filling system"), says what the output
 * is, has one main owner, and is created only by management. Tasks sit under it.
 * A goal is at one of three distances: now, next or later.
 */
export const HORIZONS = ['now', 'next', 'later'] as const;
export type Horizon = (typeof HORIZONS)[number];

export const HORIZON_LABEL: Record<Horizon, string> = { now: 'Now', next: 'Next', later: 'Later' };

export const GOAL_STATUSES = ['open', 'closed', 'dropped'] as const;
export type GoalStatus = (typeof GOAL_STATUSES)[number];

/** What management answers when a goal's tasks have run out (PRD 22 R20). */
export const GOAL_CHECK_OUTCOMES = ['met', 'more_tasks', 'new_plan'] as const;
export type GoalCheckOutcome = (typeof GOAL_CHECK_OUTCOMES)[number];

export const GOAL_TITLE_MAX = 80;
export const GOAL_OUTPUT_MAX = 600;
export const GOAL_NOTE_MAX = 600;

/** Soft caps (PRD 23). Stored in hub_settings; these are the defaults. */
export const DEFAULT_NOW_CAP = 6;
export const DEFAULT_ACTIVE_GOAL_CAP = 3;
export const DEFAULT_LATER_FLAG_DAYS = 60;

export function isHorizon(v: unknown): v is Horizon {
	return typeof v === 'string' && (HORIZONS as readonly string[]).includes(v);
}

export type GoalPerson = { _id: string; username: string };

export type GoalCounts = {
	/** Under the goal, on nobody's list yet. */
	queued: number;
	/** On someone's list: on_list, doing or waiting. */
	onLists: number;
	doing: number;
	waiting: number;
	done: number;
	dropped: number;
};

export type GoalCheck = { at: string; by: string; outcome: GoalCheckOutcome; note: string | null };

export type GoalView = {
	id: string;
	/** GOAL-001 */
	number: string | null;
	title: string;
	/** What exists or is true when the goal is done. Required before a goal can be Now. */
	output: string | null;
	owner: GoalPerson | null;
	horizon: Horizon;
	/** Order inside its horizon, lowest first. */
	rank: number;
	status: GoalStatus;
	plan: { id: string; title: string; version: string | null } | null;
	/** Starts at 1; goes up each time a new plan version replaces the old one. */
	cycle: number;
	counts: GoalCounts;
	/** Open, in Now, no task left on a list or queued, and a task under it has closed since the last check: management must say met, more tasks or new plan. */
	needsCheck: boolean;
	/** In Later and untouched for longer than laterFlagDays. Never removed automatically. */
	flagged: boolean;
	checks: GoalCheck[];
	createdAt: string;
	updatedAt: string;
	closedAt: string | null;
	closeNote: string | null;
	/** PRD 23 R21: the owner also does the goal's tasks, so a queued task with no planned person goes to the owner. Default false. */
	ownerDoesWork?: boolean;
	/** PRD 23 R24: queued tasks with no planned person ("Needs A Person"). Always 0 when `ownerDoesWork`. */
	unassigned?: number;
};

/** A task as shown under its goal. */
export type GoalTask = {
	id: string;
	trackingNumber: string | null;
	title: string;
	listStatus: string;
	assignee: GoalPerson | null;
	/** Who it goes to when it is pulled onto a list. null = nobody yet ("Needs A Person", PRD 23 R21); the goal's owner only when the goal has `ownerDoesWork`. */
	plannedFor: GoalPerson | null;
	/** Order inside the goal, lowest first. */
	goalOrder: number;
	workMode: string;
	estimateDays: number | null;
	needs: string[];
};

/** The short goal reference carried on a list item. */
export type GoalRef = { id: string; number: string | null; title: string; horizon: Horizon; /** Set only when true (PRD 23 R21). */ ownerDoesWork?: boolean };

/** One line of the nightly Now plan (PRD 23). */
export type NowPull = { taskId: string; userId: string; username: string; goalId: string | null; reason: string };
export type NowPlan = {
	day: string;
	pulls: NowPull[];
	/** People over the soft cap, for the summary. Nothing is taken off a list automatically. */
	overCap: { username: string; open: number; cap: number }[];
	/** Now goals with nothing left to pull and nothing on a list. */
	needsCheck: string[];
	/**
	 * PRD 23 R21: queued tasks under Now goals with no planned person, in goal rank then queue order.
	 * They are not pulled for the goal's owner; they wait for a manager to name someone.
	 * Always present on a plan from `buildNowPlan` and the API; optional here so a hand-written plan (a fixture) stays valid.
	 */
	unassigned?: NowUnassigned[];
	/**
	 * PRD 23 R23: every active person below the cap, people with nothing planned for them included.
	 * `open` is their Now load once this plan's pulls are on their list, so `cap - open` is the room left.
	 */
	room?: NowRoom[];
};
export type NowUnassigned = { taskId: string; goalId: string; trackingNumber?: string | null; title?: string };
export type NowRoom = { username: string; open: number; cap: number; userId?: string };

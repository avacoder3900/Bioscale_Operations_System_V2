/**
 * `hub_settings` reads and the runner's "last seen" stamp (PRD 07 § 5.2, R12).
 * The off switch itself is written in sessions.ts (it also cancels waiting requests).
 */
import { connectDB, HubSetting } from '$lib/server/db';
import { isRunnerQuiet } from './state.js';
import { DEFAULT_ACTIVE_GOAL_CAP, DEFAULT_LATER_FLAG_DAYS, DEFAULT_NOW_CAP } from '$lib/shared/goals';

export type HubSettingsView = {
	spawnEnabled: boolean;
	updatedBy: string | null;
	updatedAt: string | null;
	runnerLastSeenAt: string | null;
	runnerLastSeenId: string | null;
	runnerAlertSentAt: string | null;
};
export type RunnerStatus = { lastSeenAt: string | null; id: string | null; silent: boolean };

const iso = (d: unknown): string | null => (d ? new Date(d as string).toISOString() : null);

export async function getHubSettings(): Promise<HubSettingsView> {
	await connectDB();
	const doc = (await HubSetting.findById('hub').lean()) as any;
	return {
		spawnEnabled: doc?.spawnEnabled === true, // missing document → off
		updatedBy: doc?.updatedBy ?? null,
		updatedAt: iso(doc?.updatedAt),
		runnerLastSeenAt: iso(doc?.runnerLastSeenAt),
		runnerLastSeenId: doc?.runnerLastSeenId ?? null,
		runnerAlertSentAt: iso(doc?.runnerAlertSentAt)
	};
}

export function runnerStatusOf(s: HubSettingsView, now: Date = new Date()): RunnerStatus {
	return { lastSeenAt: s.runnerLastSeenAt, id: s.runnerLastSeenId, silent: isRunnerQuiet(s.runnerLastSeenAt, now) };
}

/** R12: every authenticated runner call. Never creates `spawnEnabled` (a missing value stays "off"). */
export async function touchRunnerSeen(runnerId: string, now: Date = new Date()): Promise<void> {
	try {
		await connectDB();
		await HubSetting.updateOne({ _id: 'hub' }, { $set: { runnerLastSeenAt: now, runnerLastSeenId: runnerId } }, { upsert: true, strict: false });
	} catch (e) {
		console.warn('[hub] could not record runner last seen:', e instanceof Error ? e.message : e);
	}
}

/** PRD 23 R1: the soft caps. `now` = tasks on a Now list, `activeGoals` = active goals a person, `laterFlagDays` = age that flags a Later item. */
export type GoalCaps = { now: number; activeGoals: number; laterFlagDays: number; /** PRD 22 R22: advice only. */ goalCountAdvice: number };
export const DEFAULT_GOAL_COUNT_ADVICE = 10;
export const DEFAULT_GOAL_CAPS: GoalCaps = { now: DEFAULT_NOW_CAP, activeGoals: DEFAULT_ACTIVE_GOAL_CAP, laterFlagDays: DEFAULT_LATER_FLAG_DAYS, goalCountAdvice: DEFAULT_GOAL_COUNT_ADVICE };
export const GOAL_CAP_LIMITS: Record<keyof GoalCaps, [number, number]> = { now: [1, 30], activeGoals: [1, 20], laterFlagDays: [1, 3650], goalCountAdvice: [1, 200] };

const capOf = (v: unknown, key: keyof GoalCaps): number => {
	const [min, max] = GOAL_CAP_LIMITS[key];
	return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : DEFAULT_GOAL_CAPS[key];
};

/** Pure: the caps a settings document carries; anything missing or out of range reads as the default. */
export function goalCapsOf(doc: any): GoalCaps {
	return { now: capOf(doc?.nowCap, 'now'), activeGoals: capOf(doc?.activeGoalCap, 'activeGoals'), laterFlagDays: capOf(doc?.laterFlagDays, 'laterFlagDays'), goalCountAdvice: capOf(doc?.goalCountAdvice, 'goalCountAdvice') };
}

/** The one place the caps are read (PRD 23 R1). */
export async function goalCaps(): Promise<GoalCaps> {
	await connectDB();
	return goalCapsOf(await HubSetting.findById('hub').select('nowCap activeGoalCap laterFlagDays goalCountAdvice').lean());
}

/** Write the caps a manager changed (the caller audits it; `updatedBy` stays the Spawn switch's). Returns the caps as stored, or null when a value is out of range. */
export async function writeGoalCaps(patch: Partial<Record<keyof GoalCaps, unknown>>): Promise<GoalCaps | null> {
	const field: Record<keyof GoalCaps, string> = { now: 'nowCap', activeGoals: 'activeGoalCap', laterFlagDays: 'laterFlagDays', goalCountAdvice: 'goalCountAdvice' };
	const $set: Record<string, unknown> = {};
	for (const key of Object.keys(field) as (keyof GoalCaps)[]) {
		const v = patch?.[key];
		if (v === undefined) continue;
		const [min, max] = GOAL_CAP_LIMITS[key];
		if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) return null;
		$set[field[key]] = v;
	}
	await connectDB();
	if (Object.keys($set).length) {
		await HubSetting.updateOne({ _id: 'hub' }, { $set }, { upsert: true });
	}
	return goalCaps();
}

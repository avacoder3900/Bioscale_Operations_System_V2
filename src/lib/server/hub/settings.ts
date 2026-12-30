/**
 * `hub_settings` reads and the runner's "last seen" stamp (PRD 07 § 5.2, R12).
 * The off switch itself is written in sessions.ts (it also cancels waiting requests).
 */
import { connectDB, HubSetting } from '$lib/server/db';
import { isRunnerQuiet } from './state.js';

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

/**
 * The arm link that matters during a step run (2026-12-09): the OT-2 step
 * runner's own cable link to the arm Pi, from its heartbeat in
 * step_program_runners (armLink, written about every 10 s).
 *
 * The Robot Arm page's own reach to the Pi goes over the internet (Vercel →
 * Tailscale Funnel), and a blip there used to show "Arm Unreachable" in red
 * while the run, which talks to the arm over the cable, was fine. While a
 * step run is active and its runner's heartbeat is fresh, the page shows this
 * link instead. With no active run (or a silent runner) it returns null and
 * the page falls back to its own check.
 */
import { connectDB, StepProgramRunner } from '$lib/server/db';

/** States in which the runner is driving the arm. */
const ACTIVE_STATES = ['preflight', 'running', 'paused', 'stopping'];
/** A heartbeat older than this does not count (the runner beats about every 10 s). */
export const RUNNER_LINK_FRESH_MS = 30_000;

export interface RunnerArmLink {
	deviceId: string;
	/** The robot's name from its health (e.g. OT2CEP20200217B07), or null. */
	robotName: string | null;
	runId: string | null;
	state: string;
	/** The runner's cable link to the arm Pi. null: the runner did not say. */
	up: boolean | null;
	rttMs: number | null;
	/** The heartbeat's time (ISO). */
	seenAt: string;
}

interface RunnerRow {
	_id: string;
	lastSeenAt: Date;
	state?: string | null;
	runId?: string | null;
	robot?: { name?: string | null } | null;
	armLink?: { up?: boolean | null; rttMs?: number | null } | null;
}

export function toRunnerArmLink(row: RunnerRow | null, now = Date.now()): RunnerArmLink | null {
	if (!row || !row.state || !ACTIVE_STATES.includes(row.state)) return null;
	const seen = new Date(row.lastSeenAt).getTime();
	if (!Number.isFinite(seen) || now - seen > RUNNER_LINK_FRESH_MS) return null;
	return {
		deviceId: row._id,
		robotName: row.robot?.name ?? null,
		runId: row.runId ?? null,
		state: row.state,
		up: typeof row.armLink?.up === 'boolean' ? row.armLink.up : null,
		rttMs: typeof row.armLink?.rttMs === 'number' ? row.armLink.rttMs : null,
		seenAt: new Date(seen).toISOString()
	};
}

/**
 * The active runner's arm link, or null. With `robotId` (the Opentron of the
 * Robot Arm Set picked on the page) only that robot's runner counts.
 * Soft: a database error is null, never a throw.
 */
export async function getRunnerArmLink(robotId?: string | null): Promise<RunnerArmLink | null> {
	try {
		await connectDB();
		const row = (await StepProgramRunner.findOne({
			...(robotId ? { robotId } : {}),
			state: { $in: ACTIVE_STATES },
			lastSeenAt: { $gte: new Date(Date.now() - RUNNER_LINK_FRESH_MS) }
		})
			.sort({ lastSeenAt: -1 })
			.select('lastSeenAt state runId robot.name armLink')
			.lean()) as RunnerRow | null;
		return toRunnerArmLink(row);
	} catch {
		return null;
	}
}

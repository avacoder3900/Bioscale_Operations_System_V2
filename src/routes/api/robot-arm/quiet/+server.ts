/**
 * Who has gone quiet (2026-12-08): the Run tab's Recover button shows only when something stops answering.
 *
 *   GET /api/robot-arm/quiet?robot=<robotId>   (logged-in user)
 *     → { at, armPi: { answering, detail }, runner: { known, answering, quietMs, detail, macHelper, runId }, ot2: { answering, quietMs, detail } }
 *
 * One read per part, every few seconds:
 *   armPi   GET /sessions/active on the Pi of the Robot Arm Set picked on the Robot Arm pages (any reply under 500 counts; no OT-2 involved).
 *   runner  the step runner's last check-in (step_program_runners.lastSeenAt). It checks in every 10 s
 *           (runner.py HEARTBEAT_S), so it is quiet once a check-in is 2 s overdue; quietMs counts from then.
 *           known false when this robot has no step runner. macHelper: whether the runner reaches the lab
 *           Mac's floor helper (runner 0.6.1+); null while it is quiet, or when it is not configured or older.
 *   ot2     the robot's bridge heartbeat (getRobotsHealth): offline or hung is quiet.
 * The page decides when Recover shows (arm Pi or runner quiet 15 s; everything quiet always includes the Pi).
 */
import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requirePermission } from '$lib/server/permissions';
import { connectDB, Equipment, StepProgramRunner } from '$lib/server/db';
import { getRobotsHealth } from '$lib/server/opentrons/health';
import { armClientFor, type ArmClient } from '$lib/server/robot-arm-client';
import { selectedRobotArmSet } from '$lib/server/robot-arm-set';

export const config = { maxDuration: 20 };

/** The runner checks in every 10 s (runner.py HEARTBEAT_S); 2 s late counts as quiet. */
const RUNNER_BEAT_MS = 10_000;
const RUNNER_GRACE_MS = 2_000;
const RUNNER_QUIET_MS = RUNNER_BEAT_MS + RUNNER_GRACE_MS;

async function armPi(arm: ArmClient): Promise<{ answering: boolean; detail: string | null }> {
	try {
		const r = await arm.fetchRaw('/sessions/active', { timeoutMs: 4000 });
		return r.status < 500 ? { answering: true, detail: null } : { answering: false, detail: `Arm Pi ${r.status}` };
	} catch (e) {
		return { answering: false, detail: e instanceof Error ? e.message : String(e) };
	}
}

export const GET: RequestHandler = async ({ locals, url, cookies }) => {
	if (!locals.user) error(401, 'Not authenticated');
	requirePermission(locals.user, 'manufacturing:read');
	const robotId = url.searchParams.get('robot');
	if (!robotId) error(400, 'robot is required');
	await connectDB();
	const now = Date.now();
	const set = await selectedRobotArmSet(cookies);
	const [pi, runnerDoc, robot] = await Promise.all([
		armPi(armClientFor(set ?? undefined)),
		StepProgramRunner.findOne({ robotId }).sort({ lastSeenAt: -1 }).select('lastSeenAt floorLink runId').lean() as Promise<{ lastSeenAt?: Date; floorLink?: { up?: boolean | null }; runId?: string | null } | null>,
		Equipment.findById(robotId).select('_id name').lean() as Promise<{ _id: string; name?: string } | null>
	]);

	const seen = runnerDoc?.lastSeenAt ? new Date(runnerDoc.lastSeenAt).getTime() : null;
	const runnerAge = seen == null ? null : Math.max(0, now - seen);
	const runnerAnswering = runnerAge != null && runnerAge <= RUNNER_QUIET_MS;
	const floorUp = runnerDoc?.floorLink?.up;
	const runner = {
		known: !!runnerDoc,
		answering: runnerAnswering,
		macHelper: runnerAnswering && typeof floorUp === 'boolean' ? floorUp : null,
		// The run the runner is on, so every browser on the Run tab picks it up (2026-12-09).
		runId: runnerAnswering && runnerDoc?.runId ? String(runnerDoc.runId) : null,
		// Time NOT answering: from the moment the overdue check-in should have come, not from the last one.
		quietMs: runnerAge != null && runnerAge > RUNNER_QUIET_MS ? runnerAge - RUNNER_QUIET_MS : 0,
		detail: runnerAge == null ? null : `Last check-in ${Math.round(runnerAge / 1000)} s ago`
	};

	let ot2 = { answering: true, quietMs: 0, detail: null as string | null };
	if (robot) {
		const h = (await getRobotsHealth([{ _id: String(robot._id), name: robot.name ?? null }]))[String(robot._id)];
		if (h && (h.status === 'offline' || h.status === 'hung')) {
			ot2 = { answering: false, quietMs: h.lastBeatMsAgo ?? 0, detail: h.detail };
		}
	}

	return json({ at: new Date(now).toISOString(), armPi: pi, runner, ot2 }, { headers: { 'Cache-Control': 'no-store' } });
};

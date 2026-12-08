/**
 * Who has gone quiet (2026-12-08): the Run tab's Recover button shows only when something stops answering.
 *
 *   GET /api/robot-arm/quiet?robot=<robotId>   (logged-in user)
 *     → { at, armPi: { answering, detail }, runner: { known, answering, quietMs, detail }, ot2: { answering, quietMs, detail } }
 *
 * One read per part, every few seconds:
 *   armPi   GET /sessions/active on the Pi (any reply under 500 counts; no OT-2 involved).
 *   runner  the step runner's last check-in (step_program_runners.lastSeenAt; it checks in about every second).
 *           known false when this robot has no step runner.
 *   ot2     the robot's bridge heartbeat (getRobotsHealth): offline or hung is quiet.
 * The page decides when Recover shows (arm Pi or runner quiet 15 s; everything quiet always includes the Pi).
 */
import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requirePermission } from '$lib/server/permissions';
import { connectDB, Equipment, StepProgramRunner } from '$lib/server/db';
import { getRobotsHealth } from '$lib/server/opentrons/health';
import { robotArmFetchRaw } from '$lib/server/robot-arm-client';

export const config = { maxDuration: 20 };

/** The runner checks in about every second; past this it is quiet. */
const RUNNER_QUIET_MS = 5000;

async function armPi(): Promise<{ answering: boolean; detail: string | null }> {
	try {
		const r = await robotArmFetchRaw('/sessions/active', { timeoutMs: 4000 });
		return r.status < 500 ? { answering: true, detail: null } : { answering: false, detail: `Arm Pi ${r.status}` };
	} catch (e) {
		return { answering: false, detail: e instanceof Error ? e.message : String(e) };
	}
}

export const GET: RequestHandler = async ({ locals, url }) => {
	if (!locals.user) error(401, 'Not authenticated');
	requirePermission(locals.user, 'manufacturing:read');
	const robotId = url.searchParams.get('robot');
	if (!robotId) error(400, 'robot is required');
	await connectDB();
	const now = Date.now();
	const [pi, runnerDoc, robot] = await Promise.all([
		armPi(),
		StepProgramRunner.findOne({ robotId }).sort({ lastSeenAt: -1 }).select('lastSeenAt').lean() as Promise<{ lastSeenAt?: Date } | null>,
		Equipment.findById(robotId).select('_id name').lean() as Promise<{ _id: string; name?: string } | null>
	]);

	const seen = runnerDoc?.lastSeenAt ? new Date(runnerDoc.lastSeenAt).getTime() : null;
	const runnerAge = seen == null ? null : Math.max(0, now - seen);
	const runner = {
		known: !!runnerDoc,
		answering: runnerAge != null && runnerAge <= RUNNER_QUIET_MS,
		quietMs: runnerAge != null && runnerAge > RUNNER_QUIET_MS ? runnerAge : 0,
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

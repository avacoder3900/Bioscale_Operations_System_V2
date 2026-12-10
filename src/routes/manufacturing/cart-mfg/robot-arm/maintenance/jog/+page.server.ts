/**
 * Robot Arm — Jog page.
 *
 * Per-joint single-step jog (/servos/{id}/jog) and torque on/off (/torque).
 * load() reports whether a session is running so the buttons can be disabled.
 *
 * Per Robot Arm Set (2026-12-10): the picked Set's arm, and a jog holds that
 * Set's motion lease while it moves, so it never runs under another BIMS
 * mover (Return Home, Play, a Step Program run).
 */
import { fail, redirect } from '@sveltejs/kit';
import { connectDB } from '$lib/server/db/connection';
import { requirePermission } from '$lib/server/permissions';
import { armClientFor, type ArmClient } from '$lib/server/robot-arm-client';
import { selectedRobotArmSet } from '$lib/server/robot-arm-set';
import { ArmMotionBusy, claimArmMotion, releaseArmMotion } from '$lib/server/robot-arm-motion';
import type { Actions, PageServerLoad } from './$types';

/** The jog lease: one jog request, released as soon as the Pi answers. */
const JOG_LEASE_MS = 15_000;

async function pickedArm(cookies: { get(name: string): string | undefined }) {
	const set = await selectedRobotArmSet(cookies);
	return { set, robotArm: armClientFor(set ?? undefined) };
}

async function safeActive(robotArm: ArmClient) {
	try {
		return (await robotArm.getActive()).active;
	} catch {
		return null;
	}
}

/**
 * Identifier the 2s session poll invalidates. Without it the poll has to use
 * invalidateAll(), which re-runs the arm +layout.server.ts too — so it would
 * also re-request the camera list and the preflight from the Pi every two
 * seconds, forever, on the one tab where the operator is most likely to be
 * actively moving the arm.
 */
// NOT exported. SvelteKit validates the export surface of +page.server.ts and
// rejects anything outside {load, actions, prerender, csr, ssr, trailingSlash,
// config, entries} or an underscore prefix — an arbitrary named export fails
// the build with "Invalid export". svelte-check does not catch this, so it
// only shows up in a real build. Exporting it would buy nothing anyway: a
// +page.server.ts module cannot be imported into client code, so the .svelte
// side has to repeat the literal regardless.
const ARM_ACTIVE_DEP = 'arm:active';

export const load: PageServerLoad = async ({ locals, depends, cookies }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'manufacturing:read');
	await connectDB();

	depends(ARM_ACTIVE_DEP);

	return { active: await safeActive((await pickedArm(cookies)).robotArm) };
};

export const actions: Actions = {
	torqueOn: async ({ locals, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		const { robotArm } = await pickedArm(cookies);
		try {
			await robotArm.setTorque(true);
			return { success: 'torque enabled' };
		} catch (err) {
			return fail(502, { error: (err as Error).message });
		}
	},

	torqueOff: async ({ locals, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		const { robotArm } = await pickedArm(cookies);
		try {
			await robotArm.setTorque(false);
			return { success: 'torque disabled (arm will sag under gravity)' };
		} catch (err) {
			return fail(502, { error: (err as Error).message });
		}
	},

	jogJoint: async ({ request, locals, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		const data = await request.formData();
		const sid = parseInt(data.get('sid')?.toString() ?? '', 10);
		const delta = parseInt(data.get('delta_steps')?.toString() ?? '', 10);
		if (!Number.isFinite(sid) || sid < 1 || sid > 6) {
			return fail(400, { error: 'sid must be 1..6' });
		}
		if (!Number.isFinite(delta) || delta === 0) {
			return fail(400, { error: 'delta_steps must be a non-zero integer' });
		}
		const { set, robotArm } = await pickedArm(cookies);
		const owner = `jog:${crypto.randomUUID()}`;
		const lease = set ? { set } : {};
		try {
			await claimArmMotion({ owner, label: 'Jog', username: locals.user.username, ttlMs: JOG_LEASE_MS, ...lease });
		} catch (err) {
			if (err instanceof ArmMotionBusy) return fail(409, { error: err.message });
			return fail(502, { error: (err as Error).message });
		}
		try {
			const r = await robotArm.jogJoint(sid, delta);
			return { success: `J${sid} ${delta > 0 ? '+' : ''}${delta} → ${r.goal}` };
		} catch (err) {
			const msg = (err as Error).message;
			const status = msg.includes('robot-arm 409') ? 409 : 502;
			return fail(status, { error: msg });
		} finally {
			await releaseArmMotion(owner, 0, set ?? undefined);
		}
	}
};

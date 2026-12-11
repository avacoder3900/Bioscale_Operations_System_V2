/**
 * Calibrate → Home (2026-12-04): the one shared Home, servos 1–5 in encoder
 * steps. Return Home drives here; the camera check runs only while a camera's
 * calibration was taken at this Home. Logic: $lib/server/robot-arm-home.
 *
 * The Home of the Robot Arm Set picked on the Robot Arm pages
 * (selectedRobotArmSet), with that Set's cameras and Pi.
 */
import { fail, redirect } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { connectDB } from '$lib/server/db';
import { RobotArmTagCalibration } from '$lib/server/db/models';
import { getHome, saveHome, positionsToSteps } from '$lib/server/robot-arm-home';
import { readServos } from '$lib/server/robot-arm-vision';
import { selectedRobotArmSet, type RobotArmSetLike } from '$lib/server/robot-arm-set';
import { setDataFilter } from '$lib/server/robot-arm-set-data';
import { HOME_SERVO_IDS, residuals } from '$lib/robot-arm/home-calibration';
import type { Actions, PageServerLoad } from './$types';

async function cameraStatus(positions: number[] | null, set: RobotArmSetLike | null) {
	await connectDB();
	const cals = (await RobotArmTagCalibration.find({ status: 'active', ...setDataFilter(set) }).select('cameraName jointSteps capturedAt').sort({ cameraName: 1 }).lean()) as any[];
	const home = positions ? positionsToSteps(positions) : null;
	return cals.map((c) => {
		const raw = c.jointSteps instanceof Map ? Object.fromEntries(c.jointSteps) : c.jointSteps;
		const steps = raw ? Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, Number(v)])) : null;
		const r = home && steps ? residuals(steps, home) : null;
		return {
			cameraName: String(c.cameraName),
			capturedAt: c.capturedAt ? new Date(c.capturedAt).toISOString() : null,
			current: !!r && r.off.length === 0,
			off: r?.off ?? []
		};
	});
}

export const load: PageServerLoad = async ({ locals, cookies }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'manufacturing:read');
	const set = await selectedRobotArmSet(cookies);
	const home = await getHome(set);
	const cameras = await cameraStatus(home.positions, set).catch(() => []);
	return JSON.parse(JSON.stringify({ home, cameras }));
};

function positionsFrom(d: FormData): unknown[] {
	return HOME_SERVO_IDS.map((sid) => d.get(`servo${sid}`)?.toString() ?? '');
}

export const actions: Actions = {
	save: async ({ request, locals, cookies }) => {
		if (!locals.user) redirect(302, '/login');
		requirePermission(locals.user, 'manufacturing:write');
		try {
			const home = await saveHome({ _id: locals.user._id, username: locals.user.username }, positionsFrom(await request.formData()), await selectedRobotArmSet(cookies));
			return { success: 'Home Saved.', home };
		} catch (err) {
			return fail(400, { error: err instanceof Error ? err.message : String(err) });
		}
	},
	read: async ({ locals, cookies }) => {
		if (!locals.user) redirect(302, '/login');
		requirePermission(locals.user, 'manufacturing:read');
		try {
			const s = await readServos(await selectedRobotArmSet(cookies));
			return { readPositions: HOME_SERVO_IDS.map((sid) => s.steps[String(sid)]) };
		} catch (err) {
			return fail(502, { error: err instanceof Error ? err.message : String(err) });
		}
	}
};

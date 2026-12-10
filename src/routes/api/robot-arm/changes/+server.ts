/**
 * The Pi's way into the robot arm Change Log (2026-11-06).
 *
 *   POST /api/robot-arm/changes   the arm Pi ($lib/server/arm-pi-auth: its own signature, or the
 *                                 shared ROBOT_ARM_API_KEY as Set 1), or the agent key
 *        { host?: string, changes: [{ hardware, key, target?, oldValue?, newValue?, unit?,
 *                                     note?, details?, page?, source?, at? }, ...] }   (≤ 50)
 *        → { written, rejected: [{ index, reason }], failed: [index, ...] }
 *
 * Written by services/robot-arm/src/server/bims_changes.py: gain writes
 * (servo_config.py), router installs (scripts/install_*.py via
 * scripts/bims_report.py), service starts (install_change_reporter.py) and
 * changes typed by hand on the Pi. Labels are the same as every other row
 * ($lib/robot-arm/change-labels); `rejected` rows had a bad label and the Pi
 * drops them, `failed` rows could not be stored and the Pi keeps them pending.
 * changedBy is the Pi's hostname, never a BIMS user.
 */
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { isAgentApiKey } from '$lib/server/api-auth';
import { authenticateArmPi } from '$lib/server/arm-pi-auth';
import { logArmChange } from '$lib/server/robot-arm-change-log';
import { parseChangesBody } from './body';

export const POST: RequestHandler = async ({ request }) => {
	const caller = await authenticateArmPi(request);
	if (!caller.ok && !isAgentApiKey(request)) return json({ error: caller.error }, { status: caller.status });
	// Rows go to the calling Pi's Set; the agent key names none (the default Set).
	const setId = caller.ok ? (caller.set?._id ?? null) : null;
	const parsed = parseChangesBody(await request.json().catch(() => null));
	const who = { _id: 'arm-pi', username: parsed.host ?? 'arm-pi' };
	let written = 0;
	const failed: number[] = [];
	for (const { index, change } of parsed.changes) {
		const id = await logArmChange(who, change, { setId });
		if (id) written++;
		else failed.push(index);
	}
	return json({ written, rejected: parsed.rejected, failed });
};

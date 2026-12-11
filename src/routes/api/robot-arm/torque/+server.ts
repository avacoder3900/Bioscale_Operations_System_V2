/**
 * Follower torque, for the camera card on every Robot Arm tab.
 *
 *   GET  → { torqueOn: true | false | null, servos: [{ id, torque }] }
 *   POST { enable: boolean }
 *        → { torqueOn, mode: 'off' | 'hold' }
 *
 * Turning torque ON goes through the Pi's hold route (goal := present,
 * then torque on) so the arm stays where it is. Refused (409) while a
 * session owns the arm: a session controls torque itself.
 *
 * Per Robot Arm Set (2026-12-11): the arm of the Set picked on the arm pages
 * (SET_COOKIE); with no Set row, the default client as before.
 */
import { error, json } from '@sveltejs/kit';
import { AuditLog, generateId } from '$lib/server/db';
import { floorArmAudit } from '$lib/server/robot-arm-move-log';
import { requirePermission } from '$lib/server/permissions';
import { armClientFor, type ArmClient } from '$lib/server/robot-arm-client';
import { logArmChange } from '$lib/server/robot-arm-change-log';
import { selectedRobotArmSet } from '$lib/server/robot-arm-set';
import { pickedArm } from '$lib/server/robot-arm-set-picker';
import type { RequestHandler } from './$types';

async function readTorque(robotArm: ArmClient): Promise<{ torqueOn: boolean | null; servos: { id: number; torque: boolean | null }[] }> {
	const servos = await robotArm.listServos();
	const rows = (Array.isArray(servos) ? servos : []).filter((s) => s && Number.isFinite(s.id)).map((s) => ({ id: s.id, torque: typeof s.torque === 'boolean' ? s.torque : null }));
	const known = rows.map((r) => r.torque).filter((t): t is boolean => t !== null);
	// All on → true, all off → false, mixed or unreported → null.
	const torqueOn = !known.length ? null : known.every(Boolean) ? true : known.every((t) => !t) ? false : null;
	return { torqueOn, servos: rows };
}

export const GET: RequestHandler = async ({ locals, cookies }) => {
	if (!locals.user) error(401, 'Not authenticated');
	requirePermission(locals.user, 'manufacturing:read');
	const robotArm = (await pickedArm(cookies)).arm;
	try {
		return json(await readTorque(robotArm), { headers: { 'Cache-Control': 'no-store' } });
	} catch (err) {
		console.error('[arm-torque] read failed:', err instanceof Error ? err.message : err);
		error(502, 'Could not read the servos');
	}
};

export const POST: RequestHandler = async ({ locals, request, cookies }) => {
	if (!locals.user) error(401, 'Not authenticated');
	requirePermission(locals.user, 'manufacturing:write');
	// A Set that cannot be read falls back to the default Set's arm, as before Sets.
	const set = await selectedRobotArmSet(cookies).catch(() => null);
	const robotArm = armClientFor(set ?? undefined);
	const body = await request.json().catch(() => null);
	if (typeof body?.enable !== 'boolean') error(400, 'enable must be true or false');
	const enable: boolean = body.enable;

	let active;
	try {
		active = (await robotArm.getActive()).active;
	} catch (err) {
		error(502, `Cannot reach the arm: ${err instanceof Error ? err.message : String(err)}`);
	}
	if (active) error(409, `A ${active.kind} session is using the arm — stop it first.`);

	let mode: 'off' | 'hold' = 'off';
	try {
		if (!enable) {
			await robotArm.setTorque(false);
		} else {
			await robotArm.holdServos();
			mode = 'hold';
		}
	} catch (err) {
		error(502, `Torque ${enable ? 'on' : 'off'} failed: ${err instanceof Error ? err.message : String(err)}`);
	}

	const auditRow = {
		_id: generateId(),
		tableName: 'robot_arm_servos',
		recordId: 'follower',
		action: enable ? 'robot_arm.torque.on' : 'robot_arm.torque.off',
		newData: { userId: locals.user._id, enable, mode, ...(set ? { setId: set._id } : {}) },
		changedBy: locals.user.username,
		changedAt: new Date()
	};
	// On the floor with a logged-in user behind it: the Floor Write API (logs.appendAudit); else as always.
	if (!(await floorArmAudit(auditRow))) await AuditLog.create(auditRow);
	await logArmChange({ _id: locals.user._id, username: locals.user.username }, { page: 'arm-card', hardware: 'servo', key: 'servo.torque', target: 'follower', newValue: enable, source: 'ui' }, { set });

	let torqueOn: boolean | null = enable;
	try {
		torqueOn = (await readTorque(robotArm)).torqueOn;
	} catch {
		/* the write succeeded; report the intent */
	}
	return json({ torqueOn, mode }, { headers: { 'Cache-Control': 'no-store' } });
};

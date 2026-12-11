/**
 * Robot arm — the one shared Home (2026-12-04, Calibrate → Home).
 *
 * Return Home, the home check and the Animate reference marker all read Home
 * from here. Until someone presses Save on the Home tab, the most recent
 * active AprilTag calibration's encoder steps stand in, so nothing changes
 * for the arm until then.
 *
 * The camera check compares the tags against the picture taken at
 * calibration; it only means something while that calibration was taken at
 * this Home (calibrationMatchesHome). After Home is edited, recalibrate at
 * the new Home to bring the camera check back.
 *
 * One Home per Robot Arm Set (2026-12-10): Set 1 keeps `_id: 'home'`, Set N's
 * is keyed by its _id (setKeys). The calibration stand-in is the Set's own
 * newest tag calibration (Step 6): Set 1 also reads the calibrations taken
 * before Sets, Set N only its own, so a new Set has no Home until it calibrates or Saves.
 */
import { connectDB, AuditLog, generateId } from '$lib/server/db';
import { RobotArmHome, RobotArmTagCalibration } from '$lib/server/db/models';
import { logArmChange } from './robot-arm-change-log';
import { HOME_SERVO_IDS, type JointSteps } from '$lib/robot-arm/home-calibration';
import { resolveSet, setKeys, type RobotArmSetLike } from './robot-arm-set';
import { setRowFilter } from './robot-arm-set-logs';
import { floorAudit, floorWrite, onFloor } from './floor/api-write';

type User = { _id: string; username: string };

/** Allowed steps per servo 1–5. Wrist roll (5) is capped 126–2500 on the Pi; Home stays inside it. */
export const HOME_LIMITS: [number, number][] = [
	[0, 4095],
	[0, 4095],
	[0, 4095],
	[0, 4095],
	[126, 2500]
];

export interface SharedHome {
	/** Servos 1–5, encoder steps; null when there is no Home at all yet. */
	positions: number[] | null;
	/** saved = the Home tab's value; calibration = not saved yet, taken from a calibration; none = neither. */
	source: 'saved' | 'calibration' | 'none';
	updatedAt: string | null;
	updatedBy: string | null;
	/** source 'calibration': the camera whose calibration stands in. */
	cameraName: string | null;
}

export function positionsToSteps(positions: number[]): JointSteps {
	const out: JointSteps = {};
	HOME_SERVO_IDS.forEach((sid, i) => (out[String(sid)] = positions[i]));
	return out;
}

function stepsToPositions(raw: unknown): number[] | null {
	const obj = raw instanceof Map ? Object.fromEntries(raw) : raw;
	if (!obj || typeof obj !== 'object') return null;
	const out = HOME_SERVO_IDS.map((sid) => Number((obj as Record<string, unknown>)[String(sid)]));
	return out.every(Number.isFinite) ? out : null;
}

export async function getHome(set?: RobotArmSetLike | null): Promise<SharedHome> {
	await connectDB();
	const s = await resolveSet(set);
	const HOME_ID = setKeys(s).homeId;
	const doc = (await RobotArmHome.findById(HOME_ID).lean()) as any;
	if (doc?.positions?.length === HOME_SERVO_IDS.length) {
		return {
			positions: doc.positions.map(Number),
			source: 'saved',
			updatedAt: doc.updatedAt ? new Date(doc.updatedAt).toISOString() : null,
			updatedBy: doc.updatedBy?.username ?? null,
			cameraName: null
		};
	}
	const cal = (await RobotArmTagCalibration.findOne({ status: 'active', jointSteps: { $ne: null }, ...setRowFilter(s) })
		.sort({ capturedAt: -1 })
		.select('cameraName jointSteps capturedAt capturedBy')
		.lean()) as any;
	const positions = cal ? stepsToPositions(cal.jointSteps) : null;
	if (!positions) return { positions: null, source: 'none', updatedAt: null, updatedBy: null, cameraName: null };
	return {
		positions,
		source: 'calibration',
		updatedAt: cal.capturedAt ? new Date(cal.capturedAt).toISOString() : null,
		updatedBy: cal.capturedBy?.username ?? null,
		cameraName: cal.cameraName ?? null
	};
}

export function cleanHomePositions(raw: unknown): number[] {
	if (!Array.isArray(raw) || raw.length !== HOME_SERVO_IDS.length) throw new Error(`Home needs ${HOME_SERVO_IDS.length} values, servos 1–5.`);
	return raw.map((v, i) => {
		const n = typeof v === 'string' && v.trim() === '' ? NaN : Number(v);
		const [lo, hi] = HOME_LIMITS[i];
		if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(`Servo ${HOME_SERVO_IDS[i]} must be a whole number of steps, ${lo}–${hi}.`);
		return n;
	});
}

export async function saveHome(user: User, raw: unknown, set?: RobotArmSetLike | null): Promise<SharedHome> {
	const positions = cleanHomePositions(raw);
	const s = await resolveSet(set);
	const HOME_ID = setKeys(s).homeId;
	const before = await getHome(s);
	const fields = { positions, updatedBy: { _id: user._id, username: user.username } };
	if (onFloor()) {
		// Floor Write API (2026-12-11): one call; edits need the internet.
		await floorWrite('settings.saveHome', { target: { id: HOME_ID }, data: { set: fields } });
		await floorAudit({ tableName: 'robot_arm_home', recordId: HOME_ID, action: 'robot_arm.home.save', details: { before: { positions: before.positions, source: before.source }, positions, userId: user._id } });
	} else {
		await RobotArmHome.updateOne({ _id: HOME_ID }, { $set: fields }, { upsert: true });
		await AuditLog.create({
			_id: generateId(),
			tableName: 'robot_arm_home',
			recordId: HOME_ID,
			action: 'robot_arm.home.save',
			oldData: { positions: before.positions, source: before.source },
			newData: { positions, userId: user._id },
			changedBy: user.username,
			changedAt: new Date()
		});
	}
	for (const [i, sid] of HOME_SERVO_IDS.entries()) {
		const oldValue = before.positions?.[i] ?? null;
		if (oldValue === positions[i]) continue;
		await logArmChange(user, { page: 'calibrate.home', hardware: 'servo', key: 'home.joint_steps', target: `servo:${sid}`, oldValue, newValue: positions[i], unit: 'steps', source: 'ui' });
	}
	return getHome(s);
}

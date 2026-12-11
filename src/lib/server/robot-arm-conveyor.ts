/**
 * Conveyor belt on the arm Pi's BCM 22 (physical pin 15): load + form actions
 * shared by every page that shows ConveyorPanel (Teach, Maintenance →
 * Conveyor). The Pi side is services/robot-arm/src/server/conveyor.py; it runs
 * a pulse in the background and answers at once, so a pulse may outlast the
 * 30 s request budget and the panel polls `conveyorStatus` to follow it.
 *
 * Action names carry a `conveyor` prefix so they can be spread into a page's
 * own actions object without colliding.
 *
 * Per Robot Arm Set (2026-12-11): the belt is the one on the picked Set's Pi
 * (SET_COOKIE). The default pulse is saved on that Set's Setup (Set 1 keeps
 * 'default'), and audit rows name that Set's Pi ('robot-arm-pi' for Set 1).
 */
import { error, fail, type RequestEvent } from '@sveltejs/kit';
import { connectDB } from '$lib/server/db/connection';
import { AuditLog, generateId } from '$lib/server/db';
import { ArmWaxFillSettings } from '$lib/server/db/models';
import { requirePermission } from '$lib/server/permissions';
import { armClientFor, type ArmClient, type ConveyorStatus } from '$lib/server/robot-arm-client';
import { logArmChange } from '$lib/server/robot-arm-change-log';
import { selectedRobotArmSet, setKeysFor } from '$lib/server/robot-arm-set';
import type { SetArg } from '$lib/server/robot-arm-set-data';
import { pickedArm } from '$lib/server/robot-arm-set-picker';
import { floorAudit, onFloor } from '$lib/server/floor/api-write';
import { saveRecord } from '$lib/server/floor/record-writes';

// Mirrors conveyor.py; the Pi is the enforcement point.
const PULSE_MIN_MS = 10;
const PULSE_MAX_MS = 600000;
const DELAY_MAX_MS = 600000;
// Used until someone saves a default (stored on ArmWaxFillSettings).
const DEFAULT_PULSE_MS = 600;

export interface ConveyorView {
	status: ConveyorStatus | null;
	statusError: string | null;
	defaultPulseMs: number;
	pulseMaxMs: number;
	delayMaxMs: number;
}

function parseMs(raw: FormDataEntryValue | null, min: number, max: number): number | null {
	const txt = raw?.toString().trim();
	const n = txt ? Number(txt) : NaN;
	if (!Number.isInteger(n) || n < min || n > max) return null;
	return n;
}

function conveyorMessage(err: unknown): string {
	const msg = (err as Error).message ?? 'unknown error';
	if (msg.includes('robot-arm 404')) {
		return 'The arm Pi does not have the conveyor endpoints yet - install conveyor.py on the Pi and restart the robot-arm service.';
	}
	if (msg.includes('robot-arm 409')) return 'A conveyor pulse is already in progress.';
	return msg;
}

async function audit(
	user: { _id: string; username: string },
	action: string,
	details: Record<string, unknown>,
	set: SetArg
) {
	await connectDB();
	const recordId = (await setKeysFor(set)).deviceEventId;
	if (onFloor()) return floorAudit({ tableName: 'robot_arm_gpio', recordId, action, details: { ...details, userId: user._id } });
	await AuditLog.create({
		_id: generateId(),
		tableName: 'robot_arm_gpio',
		recordId,
		action,
		newData: { ...details, userId: user._id },
		changedBy: user.username
	});
}

async function readStatus(arm: ArmClient): Promise<{ status: ConveyorStatus | null; statusError: string | null }> {
	try {
		return { status: await arm.conveyorStatus(), statusError: null };
	} catch (err) {
		return { status: null, statusError: conveyorMessage(err) };
	}
}

/** Never throws for a down Pi: the panel shows the error instead. `set` left out = the default Set. */
export async function loadConveyor(set?: SetArg): Promise<ConveyorView> {
	const [st, settings] = await Promise.all([
		readStatus(armClientFor(set ?? undefined)),
		connectDB()
			.then(() => setKeysFor(set))
			.then(
				(keys) =>
					ArmWaxFillSettings.findById(keys.settingsId).select('conveyorPulseMs').lean() as Promise<{
						conveyorPulseMs?: number;
					} | null>
			)
	]);
	return {
		...st,
		defaultPulseMs: settings?.conveyorPulseMs ?? DEFAULT_PULSE_MS,
		pulseMaxMs: PULSE_MAX_MS,
		delayMaxMs: DELAY_MAX_MS
	};
}

function requireWriter(locals: App.Locals) {
	if (!locals.user) error(401, 'Unauthorized');
	requirePermission(locals.user, 'manufacturing:write');
	return locals.user;
}

export const conveyorActions = {
	conveyorStatus: async ({ locals, cookies }: RequestEvent) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:read');
		return readStatus((await pickedArm(cookies)).arm);
	},

	conveyorPulse: async ({ request, locals, cookies }: RequestEvent) => {
		const user = requireWriter(locals);
		const data = await request.formData();
		const ms = parseMs(data.get('pulse_ms'), PULSE_MIN_MS, PULSE_MAX_MS);
		const delay = parseMs(data.get('delay_ms') || '0', 0, DELAY_MAX_MS);
		if (ms === null) return fail(400, { error: `Pulse must be ${PULSE_MIN_MS}-${PULSE_MAX_MS} ms` });
		if (delay === null) return fail(400, { error: `Delay must be 0-${DELAY_MAX_MS} ms` });
		const { set, arm } = await pickedArm(cookies);
		try {
			const status = await arm.conveyorPulse({ ms, delay_ms: delay });
			await audit(user, 'robot_arm.conveyor.pulse', {
				pin: status.pin,
				ms,
				delay_ms: delay,
				simulated: status.simulated
			}, set ?? undefined);
			return { status };
		} catch (err) {
			const msg = (err as Error).message ?? '';
			return fail(msg.includes('robot-arm 409') ? 409 : 502, { error: conveyorMessage(err) });
		}
	},

	// Always allowed, even with nothing running: a stop must never be refused.
	conveyorStop: async ({ locals, cookies }: RequestEvent) => {
		const user = requireWriter(locals);
		const { set, arm } = await pickedArm(cookies);
		try {
			const status = await arm.conveyorStop();
			await audit(user, 'robot_arm.conveyor.stop', {
				pin: status.pin,
				was_running: status.stopped ?? null
			}, set ?? undefined);
			return { status };
		} catch (err) {
			return fail(502, { error: conveyorMessage(err) });
		}
	},

	// Shared default pulse, for everyone: only written when Save is pressed.
	conveyorSaveDefault: async ({ request, locals, cookies }: RequestEvent) => {
		const user = requireWriter(locals);
		const data = await request.formData();
		const ms = parseMs(data.get('default_ms'), PULSE_MIN_MS, PULSE_MAX_MS);
		if (ms === null) return fail(400, { error: `Default must be ${PULSE_MIN_MS}-${PULSE_MAX_MS} ms` });
		await connectDB();
		// The picked Set's Setup: Set 1 keeps 'default'.
		const set = await selectedRobotArmSet(cookies);
		const settingsId = (await setKeysFor(set ?? undefined)).settingsId;
		const before = (await ArmWaxFillSettings.findById(settingsId).select('conveyorPulseMs').lean()) as {
			conveyorPulseMs?: number;
		} | null;
		try {
			// On the floor: settings.saveWaxFillSettings (Floor Write API, 2026-12-11); edits need the internet.
			await saveRecord('settings.saveWaxFillSettings', ArmWaxFillSettings, settingsId, {
				set: {
					conveyorPulseMs: ms,
					conveyorPulseChangedBy: { _id: user._id, username: user.username }
				}
			});
		} catch (err) {
			if (!onFloor()) throw err;
			return fail(503, { error: err instanceof Error ? err.message : 'Not Saved' });
		}
		const oldData = { conveyorPulseMs: before?.conveyorPulseMs ?? DEFAULT_PULSE_MS };
		if (onFloor()) await floorAudit({ tableName: 'arm_wax_fill_settings', recordId: settingsId, action: 'robot_arm.conveyor.default', details: { before: oldData, conveyorPulseMs: ms, userId: user._id } });
		else
			await AuditLog.create({
				_id: generateId(),
				tableName: 'arm_wax_fill_settings',
				recordId: settingsId,
				action: 'robot_arm.conveyor.default',
				oldData,
				newData: { conveyorPulseMs: ms, userId: user._id },
				changedBy: user.username
			});
		await logArmChange(user, { page: 'teach', hardware: 'conveyor', key: 'conveyor.default_ms', oldValue: before?.conveyorPulseMs ?? DEFAULT_PULSE_MS, newValue: ms, unit: 'ms', source: 'ui' }, { set });
		return { savedDefaultMs: ms };
	},

	// One write: drive BCM 22 low. Touches no pulse state on the Pi.
	conveyorForceOff: async ({ locals, cookies }: RequestEvent) => {
		const user = requireWriter(locals);
		const { set, arm } = await pickedArm(cookies);
		try {
			const status = await arm.conveyorForceOff();
			await audit(user, 'robot_arm.conveyor.force_off', { pin: status.pin }, set ?? undefined);
			return { status };
		} catch (err) {
			return fail(502, { error: conveyorMessage(err) });
		}
	}
};

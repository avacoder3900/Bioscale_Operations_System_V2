/**
 * Runner device ids (STEP-PROGRAM-1 §8): ot2-<slot>-steprunner. The slot is
 * found the same way the bridge's ot2-<slot>-bridge is (bridgeDeviceIdForRobot
 * in $lib/server/opentrons/proxy, honouring a robot's bridgeDeviceId override),
 * so a robot's runner and its bridge always share the slot.
 */
import { connectDB, OpentronsRobot } from '$lib/server/db';
import { bridgeDeviceIdForRobot } from '$lib/server/opentrons/proxy';

export const RUNNER_DEVICE_RE = /^ot2-([a-z0-9]+)-steprunner$/;

/** "b14" for a robot whose bridge is ot2-b14-bridge; null when it has no slot. */
export function robotSlot(robot: { name?: string; bridgeDeviceId?: string }): string | null {
	const m = /^ot2-([a-z0-9]+)-bridge$/i.exec(bridgeDeviceIdForRobot(robot));
	return m ? m[1].toLowerCase() : null;
}

export function runnerDeviceIdForRobot(robot: { name?: string; bridgeDeviceId?: string }): string | null {
	const slot = robotSlot(robot);
	return slot ? `ot2-${slot}-steprunner` : null;
}

export function isRunnerDeviceId(v: unknown): v is string {
	return typeof v === 'string' && RUNNER_DEVICE_RE.test(v);
}

/** The OpentronsRobot._id whose slot matches the runner's deviceId, or null. */
export async function robotIdForRunnerDevice(deviceId: string): Promise<string | null> {
	if (!isRunnerDeviceId(deviceId)) return null;
	await connectDB();
	const robots = (await OpentronsRobot.find({ isActive: { $ne: false } }).select('_id name bridgeDeviceId').lean()) as {
		_id: string;
		name?: string;
		bridgeDeviceId?: string;
	}[];
	const hit = robots.find((r) => runnerDeviceIdForRobot(r) === deviceId);
	return hit ? String(hit._id) : null;
}

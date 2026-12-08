/**
 * ARM-LINE-PIN (2026-12-08): a robot's frozen rack definitions for the robot arm workflow
 * (arm_line_labware_pins; see the model). One lookup for every arm-line reader:
 *
 *   step-program/inputs.ts           the program's rack geometry       resolveLabwareForRobot(rackLine 'arm')
 *   maintenance load-labware / jogs  the arm Studio + Stage Calibration resolveLabwareForRobot(rackLine 'arm')
 *   robot-arm/calibrate rack tabs    the wells the Studio moves to     pinnedWellsByRobot
 *   proxy.assembleProtocolUpload     an arm-stage .py's bundled racks  applyPinsToDefs
 *   freshness gate (run start)       the wells the upload must match   loadExpectedWells({ robotId, processType })
 *
 * A protocol is the arm stage when it declares the taught-cart RTPs (arm_cart_x); only those
 * uploads take the pins, so a normal cartridge fill on the same robot keeps the shared racks.
 */
import { connectDB, ArmLineLabwarePin } from '$lib/server/db';

export type PinnedDefinition = { loadName: string; namespace: string; version: number; definition: any; pinnedAt: string | null };

/** Same marker arm-wax-fill uses for a stage protocol (CART_LOCATION_RTPS[0]). */
export const ARM_STAGE_MARKER = 'variable_name="arm_cart_x"';

export const isArmStageProtocol = (source: string | Uint8Array | null | undefined): boolean => {
	if (!source) return false;
	const text = typeof source === 'string' ? source : new TextDecoder().decode(source);
	return text.includes(ARM_STAGE_MARKER);
};

/** Every pin of one robot, by load name. Empty when it has none. */
export async function armLinePins(robotId: string | null | undefined): Promise<Map<string, PinnedDefinition>> {
	const out = new Map<string, PinnedDefinition>();
	if (!robotId) return out;
	await connectDB();
	const rows = (await ArmLineLabwarePin.find({ robotId: String(robotId) }).lean()) as any[];
	for (const r of rows) {
		out.set(String(r.loadName), {
			loadName: String(r.loadName),
			namespace: String(r.namespace),
			version: Number(r.version),
			definition: r.definition,
			pinnedAt: r.pinnedAt ? new Date(r.pinnedAt).toISOString() : null
		});
	}
	return out;
}

export async function pinnedDefinition(robotId: string | null | undefined, loadName: string): Promise<PinnedDefinition | null> {
	return (await armLinePins(robotId)).get(loadName) ?? null;
}

/** Library rows with each pinned load name's definition swapped for the pin's. */
export function applyPinsToDefs<T extends { loadName?: string; definition?: any }>(defs: T[], pins: Map<string, PinnedDefinition>): T[] {
	if (!pins.size) return defs;
	return defs.map((d) => {
		const p = d?.loadName ? pins.get(String(d.loadName)) : undefined;
		return p ? { ...d, definition: p.definition } : d;
	});
}

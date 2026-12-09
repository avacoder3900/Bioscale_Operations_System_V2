/**
 * Deck geometry the simulator and the checker share (STEP-PROGRAM-1 §11, §12).
 * Pure; mirrored by the runner where it needs a point (the Safe Travel lift).
 *
 * ID CONVENTION. Simulated robot commands name the pipette 'pipette' and the
 * racks 'tiprack' / 'tuberack'. These are placeholders: the runner replaces them
 * with the ids its maintenance run returned from loadPipette / loadLabware
 * before comparing with a vector or sending a command.
 */
import type { LabwareSetup, Point3, StepProgram, ZoneName } from '../types';

export const PIPETTE_ID = 'pipette';
export const LABWARE_ID = { tiprack: 'tiprack', tuberack: 'tuberack' } as const;

/** OT-2 standard deck (ot2_standard) slot origins, mm (slots 10-12 at y 271.5, spec §14.11). */
export const OT2_SLOT_ORIGINS: Record<string, Point3> = {
	'1': { x: 0, y: 0, z: 0 },
	'2': { x: 132.5, y: 0, z: 0 },
	'3': { x: 265, y: 0, z: 0 },
	'4': { x: 0, y: 90.5, z: 0 },
	'5': { x: 132.5, y: 90.5, z: 0 },
	'6': { x: 265, y: 90.5, z: 0 },
	'7': { x: 0, y: 181, z: 0 },
	'8': { x: 132.5, y: 181, z: 0 },
	'9': { x: 265, y: 181, z: 0 },
	'10': { x: 0, y: 271.5, z: 0 },
	'11': { x: 132.5, y: 271.5, z: 0 },
	'12': { x: 265, y: 271.5, z: 0 }
};

/**
 * Where the tip goes for moveToAddressableAreaForDropTip 'fixedTrash' (slot 12),
 * approximately. Used only for zones and the timeline, never sent to the robot.
 */
export const OT2_TRASH_POINT: Point3 = { x: 347.84, y: 351.0, z: 82 };
/** Where a full `home` leaves the gantry (back right), approximately. Zones and timeline only. */
export const OT2_HOME_XY = { x: 418, y: 353 };

interface WellDef {
	x: number;
	y: number;
	z: number;
	depth: number;
}
interface LabwareDefLite {
	wells?: Record<string, WellDef>;
	ordering?: string[][];
	cornerOffsetFromSlot?: Point3;
	parameters?: { tipLength?: number; isTiprack?: boolean };
}

export function labwareSetup(program: StepProgram, role: 'tiprack' | 'tuberack'): LabwareSetup | null {
	return program.setup.labware.find((l) => l.role === role) ?? null;
}

function defOf(lw: LabwareSetup | null): LabwareDefLite | null {
	const d = lw?.definition;
	return d && typeof d === 'object' ? (d as LabwareDefLite) : null;
}

export function hasWell(program: StepProgram, role: 'tiprack' | 'tuberack', well: string): boolean {
	const w = defOf(labwareSetup(program, role))?.wells?.[well];
	return !!w && [w.x, w.y, w.z, w.depth].every((n) => Number.isFinite(n));
}

/**
 * A well's point in deck coordinates, as the engine resolves moveToWell
 * (no modules, no adapters): slot origin + cornerOffsetFromSlot + labware
 * offset + well (x, y, z [+ depth for top]) + offset. Summed in that order.
 */
export function wellPoint(
	program: StepProgram,
	role: 'tiprack' | 'tuberack',
	well: string,
	origin: 'top' | 'bottom' = 'top',
	offset: Point3 = { x: 0, y: 0, z: 0 }
): Point3 | null {
	const lw = labwareSetup(program, role);
	const def = defOf(lw);
	const w = def?.wells?.[well];
	const slot = lw ? OT2_SLOT_ORIGINS[lw.slot] : undefined;
	if (!lw || !w || !slot) return null;
	const c = def?.cornerOffsetFromSlot ?? { x: 0, y: 0, z: 0 };
	const o = lw.offset ?? { x: 0, y: 0, z: 0 };
	const wz = origin === 'top' ? w.z + w.depth : w.z;
	return {
		x: slot.x + c.x + o.x + w.x + offset.x,
		y: slot.y + c.y + o.y + w.y + offset.y,
		z: slot.z + c.z + o.z + wz + offset.z
	};
}

/** The tip rack's wells in pick order (the definition's ordering, column by column: A1, B1 … H1, A2 …). */
export function tipWells(program: StepProgram): string[] {
	const def = defOf(labwareSetup(program, 'tiprack'));
	const flat = (def?.ordering ?? []).flat();
	return flat.length ? flat : Object.keys(def?.wells ?? {});
}

/** The highest the gantry goes: a Z home leaves the tip end here (the bounds' top). */
export function topZ(program: StepProgram): number {
	return program.bounds.max.z;
}

function inXY(p: { x: number; y: number }, z: { min: Point3; max: Point3 }): boolean {
	return p.x >= z.min.x && p.x <= z.max.x && p.y >= z.min.y && p.y <= z.max.y;
}

/**
 * The zones the collision rule protects (spec §11, §14.10, §14.23): no arm motion while the OT-2 is low in one.
 * Only the barcode scanner since 2026-12-09: the arm cannot reach the OT-2 at the stage or the calibrator,
 * so those lifts may stop at the Safe Height instead of a full Z home.
 */
export const GUARDED_ZONES = ['scan'] as const;
export type GuardedZone = (typeof GUARDED_ZONES)[number];

/** The order overlapping zones are named in: these win over every other zone (a scan point over the stage counts as the stage). */
const ZONE_PRIORITY = ['stage', 'calibrator', 'scan'] as const;

/**
 * The zone a point's XY lies in. The ZONE_PRIORITY zones win over every other zone,
 * in that order; the rest go in the program's order. 'open' when no box holds it.
 */
export function zoneAtXY(program: StepProgram, p: { x: number; y: number }): ZoneName {
	for (const name of ZONE_PRIORITY) {
		for (const z of program.zones) if (z.name === name && inXY(p, z)) return name;
	}
	for (const z of program.zones) if (inXY(p, z)) return z.name;
	return 'open';
}

/** The guarded zone (the scan) the point is over, when it is below liftedZ (the collision zone). Overlapping zones do not hide it. */
export function guardedZoneAt(program: StepProgram, p: Point3 | null): GuardedZone | null {
	if (!p || !(p.z < program.liftedZ)) return null;
	for (const name of GUARDED_ZONES) {
		for (const z of program.zones) if (z.name === name && inXY(p, z)) return name;
	}
	return null;
}

/** Top of every zone box (the Safe Travel Height must clear it by 10 mm). */
export function maxZoneTop(program: StepProgram): number {
	return program.zones.reduce((m, z) => Math.max(m, z.max.z), -Infinity);
}

export function inBounds(program: StepProgram, p: Point3, eps = 1e-9): boolean {
	const b = program.bounds;
	return (
		p.x >= b.min.x - eps && p.x <= b.max.x + eps &&
		p.y >= b.min.y - eps && p.y <= b.max.y + eps &&
		p.z >= b.min.z - eps && p.z <= b.max.z + eps
	);
}

export function dist3(a: Point3, b: Point3): number {
	return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}
export function distXY(a: { x: number; y: number }, b: { x: number; y: number }): number {
	return Math.hypot(a.x - b.x, a.y - b.y);
}

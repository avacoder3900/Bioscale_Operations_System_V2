/**
 * Reading the shared Opentrons labware definitions the way the robot resolves
 * them: a well's deck position is slot origin + cornerOffsetFromSlot + the
 * well's own x/y/z (+ depth for its top) + the run's labware offset — what
 * source_well.top() / bottom() return inside the .py.
 */
import type { Point3 } from '../types';
import { slotOrigin } from './constants';

interface WellDef {
	x: number;
	y: number;
	z: number;
	depth: number;
}

function asRecord(v: unknown): Record<string, any> {
	return v && typeof v === 'object' ? (v as Record<string, any>) : {};
}

/** The labware definition JSON itself (a labware_definitions row may wrap it in `definition`). */
export function unwrapDefinition(def: unknown): Record<string, any> {
	const d = asRecord(def);
	return d.wells ? d : asRecord(d.definition);
}

export function wellDef(def: unknown, well: string): WellDef {
	const w = asRecord(unwrapDefinition(def).wells)[well];
	const n = (k: string) => Number(asRecord(w)[k]);
	if (!w || ![n('x'), n('y'), n('z'), n('depth')].every(Number.isFinite)) throw new Error(`Labware Has No Well ${well}`);
	return { x: n('x'), y: n('y'), z: n('z'), depth: n('depth') };
}

function corner(def: unknown): Point3 {
	const c = asRecord(unwrapDefinition(def).cornerOffsetFromSlot);
	return { x: Number(c.x) || 0, y: Number(c.y) || 0, z: Number(c.z) || 0 };
}

/** Deck position of a well's top and bottom centre (labware offset included). */
export function wellDeckPoints(def: unknown, slot: string, offset: Point3, well: string): { top: Point3; bottom: Point3 } {
	const w = wellDef(def, well);
	const s = slotOrigin(slot);
	const c = corner(def);
	const x = s.x + c.x + w.x + (offset.x || 0);
	const y = s.y + c.y + w.y + (offset.y || 0);
	const bottomZ = s.z + c.z + w.z + (offset.z || 0);
	return { top: { x, y, z: bottomZ + w.depth }, bottom: { x, y, z: bottomZ } };
}

/** The labware's footprint box on the deck (offset included). */
export function labwareBox(def: unknown, slot: string, offset: Point3): { min: Point3; max: Point3 } {
	const d = unwrapDefinition(def);
	const dim = asRecord(d.dimensions);
	const s = slotOrigin(slot);
	const c = corner(def);
	const x0 = s.x + c.x + (offset.x || 0);
	const y0 = s.y + c.y + (offset.y || 0);
	const z0 = s.z + c.z + (offset.z || 0);
	return {
		min: { x: x0, y: y0, z: 0 },
		max: { x: x0 + (Number(dim.xDimension) || 127.76), y: y0 + (Number(dim.yDimension) || 85.48), z: z0 + (Number(dim.zDimension) || 0) }
	};
}

/** tiprack.tip_length: the definition's parameters.tipLength. */
export function tipLength(def: unknown): number {
	const t = Number(asRecord(unwrapDefinition(def).parameters).tipLength);
	if (!Number.isFinite(t) || t <= 0) throw new Error('Tip Rack Has No Tip Length');
	return t;
}

/** tiprack.wells() order: the definition's `ordering`, column by column (A1, B1, … H1, A2 …). */
export function tipWells(def: unknown): string[] {
	const ordering = unwrapDefinition(def).ordering;
	if (Array.isArray(ordering)) return (ordering as unknown[]).flatMap((col) => (Array.isArray(col) ? col.map(String) : []));
	return Object.keys(asRecord(unwrapDefinition(def).wells));
}

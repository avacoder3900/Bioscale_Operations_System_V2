/**
 * Scanner position set writes on the floor (Floor Write API wave 3, 2026-12-11).
 * The routes call these only when onFloor(); off the floor they keep their own
 * direct writes. Every write names one set by id:
 *
 *   settings.createScannerPositionSet / settings.updateScannerPositionSet   (generic, settings.ts)
 *   settings.setDefaultScannerPositionSet   the default flag, clearing the robot's other defaults in the same call
 *   settings.archiveScannerPositionSet      Delete: archived (and its title freed), never removed
 *
 * The positional array updates the routes make off the floor ('positions.$.x', $pull)
 * become the whole positions array here; the prior array is kept in floor_api_history.
 */
import { error } from '@sveltejs/kit';
import { OpentronsScannerPositionSet, generateId } from '$lib/server/db';
import { RECORD_ID_RE } from '$lib/server/floor-api/helpers';
import { floorWrite, FloorWriteError } from '$lib/server/floor/api-write';
import { createRecord, updateRecord } from '$lib/server/floor/record-writes';

/* eslint-disable @typescript-eslint/no-explicit-any */

export { FloorWriteError };

/**
 * A new record id the Floor Write API accepts. generateId() starts with '-' or '_'
 * about one time in 32, which RECORD_ID_RE refuses, so such an id is drawn again.
 */
export function floorRecordId(): string {
	for (;;) {
		const id = generateId();
		if (RECORD_ID_RE.test(id)) return id;
	}
}

type Position = { slotIndex: number; x: number; y: number; z: number; testScanBarcode?: string; testScannedAt?: Date | string };

export async function createSetOnFloor(doc: { _id: string } & Record<string, unknown>): Promise<void> {
	await createRecord('settings.createScannerPositionSet', OpentronsScannerPositionSet, doc);
}

/** `set`: fields by name or dotted path; undefined is sent as null (cleared). */
export async function updateSetOnFloor(id: string, set: Record<string, unknown>): Promise<void> {
	const fields = Object.fromEntries(Object.entries(set).map(([k, v]) => [k, v === undefined ? null : v]));
	await updateRecord('settings.updateScannerPositionSet', OpentronsScannerPositionSet, id, { set: fields });
}

/** Sets or clears the default flag; setting it clears the robot's other default sets (read here) in the same call. */
export async function setDefaultOnFloor(id: string, robotId: string, isDefault: boolean): Promise<void> {
	const others = isDefault
		? ((await OpentronsScannerPositionSet.find({ robotId, isDefault: true, _id: { $ne: id }, archivedAt: null }).select('_id').limit(50).lean()) as any[])
		: [];
	await floorWrite('settings.setDefaultScannerPositionSet', { target: { id }, data: { isDefault, clearIds: others.map((o) => String(o._id)) } });
}

export async function archiveSetOnFloor(id: string): Promise<void> {
	await floorWrite('settings.archiveScannerPositionSet', { target: { id }, data: {} });
}

/** The positions array with one slot saved: an existing slot keeps its other fields (as 'positions.$' did). */
export function positionsWith(current: unknown, slot: Position): Position[] {
	const list = plain(current);
	const i = list.findIndex((p) => p.slotIndex === slot.slotIndex);
	if (i < 0) return [...list, slot];
	const next = [...list];
	next[i] = { ...list[i], ...slot };
	return next;
}

/** The positions array without one slot (as $pull did). */
export function positionsWithout(current: unknown, slotIndex: number): Position[] {
	return plain(current).filter((p) => p.slotIndex !== slotIndex);
}

/** A Mongoose array of subdocuments as plain JSON values. */
function plain(v: unknown): Position[] {
	return Array.isArray(v) || (v && typeof v === 'object') ? (JSON.parse(JSON.stringify(v ?? [])) as Position[]) : [];
}

/** A refused or unsent floor write as [status, message]. */
export function floorErrorOf(e: unknown): [number, string] {
	return [e instanceof FloorWriteError ? e.status : 500, e instanceof Error ? e.message : 'Not Saved'];
}

/** A refused or unsent floor write as the route's HTTP error. */
export function throwFloorError(e: unknown): never {
	const [status, message] = floorErrorOf(e);
	error(status, message);
}

/**
 * One-record writes that go through the Floor Write API on the floor and straight
 * to Mongo everywhere else (wave 2, 2026-12-11). The permission names are the
 * settings/records ones (src/lib/server/floor-api/permissions/settings.ts, records.ts).
 *
 *   createRecord('settings.createTag', RobotArmTag, { _id, ...fields })
 *   updateRecord('settings.updateTag', RobotArmTag, id, { set: { name } })
 *   saveRecord('settings.saveWaxFillSettings', ArmWaxFillSettings, id, { set })   // upsert by id
 *   updateRecord(..., { push: { edits: { each: [e], slice: -200 } } })           // $push with $each/$position/$slice
 *
 * Off the floor each is the same single-record Mongo write the call site made before.
 */
import { floorWrite, onFloor } from './api-write';
import { pushUpdate } from '$lib/server/floor-api/record-permissions';

/* eslint-disable @typescript-eslint/no-explicit-any */
type ModelAny = any;
export type PushSpec = Record<string, { each: unknown[]; position?: 0; slice?: number }>;
export interface RecordUpdate {
	set?: Record<string, unknown>;
	push?: PushSpec;
}

function mongoUpdate(u: RecordUpdate): Record<string, unknown> {
	const push = pushUpdate(u.push);
	return { ...(u.set && Object.keys(u.set).length ? { $set: u.set } : {}), ...(push ? { $push: push } : {}) };
}

function apiUpdate(u: RecordUpdate): Record<string, unknown> {
	return { ...(u.set && Object.keys(u.set).length ? { set: u.set } : {}), ...(u.push && Object.keys(u.push).length ? { push: u.push } : {}) };
}

/** Inserts one record with its own _id. */
export async function createRecord(permission: string, model: ModelAny, doc: { _id: string } & Record<string, unknown>): Promise<void> {
	if (onFloor()) {
		const { _id, ...rest } = doc;
		await floorWrite(permission, { data: { id: _id, doc: rest } });
		return;
	}
	await model.create(doc);
}

/** Changes one record by id. */
export async function updateRecord(permission: string, model: ModelAny, id: string, u: RecordUpdate): Promise<void> {
	if (onFloor()) {
		await floorWrite(permission, { target: { id }, data: apiUpdate(u) });
		return;
	}
	await model.updateOne({ _id: id }, mongoUpdate(u));
}

/** Changes one fixed-id record, creating it when it is not there yet (an upsert by id). */
export async function saveRecord(permission: string, model: ModelAny, id: string, u: RecordUpdate & { insert?: Record<string, unknown> }): Promise<void> {
	if (onFloor()) {
		await floorWrite(permission, { target: { id }, data: { set: u.set ?? {}, ...(u.push ? { push: u.push } : {}), ...(u.insert ? { insert: u.insert } : {}) } });
		return;
	}
	await model.updateOne({ _id: id }, { ...mongoUpdate(u), ...(u.insert ? { $setOnInsert: u.insert } : {}) }, { upsert: true });
}

/** Floor only: archives one record (the API never deletes). `status`: the retired status set first. */
export async function archiveOnFloor(permission: string, id: string, status?: string): Promise<{ archived: boolean } | null> {
	return floorWrite(permission, { target: { id }, data: status ? { status } : {} });
}

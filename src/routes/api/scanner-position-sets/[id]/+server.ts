/**
 * Scanner position set — fetch / update / delete.
 * GET    /api/scanner-position-sets/:id
 * PATCH  /api/scanner-position-sets/:id  { title?, isDefault?, notes?, pipetteMount?, pipetteName? }
 * DELETE /api/scanner-position-sets/:id
 */

import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requirePermission } from '$lib/server/permissions';
import { connectDB, OpentronsScannerPositionSet, AuditLog, generateId } from '$lib/server/db';
import { floorAuditRow, onFloor } from '$lib/server/floor/api-write';
import { archiveSetOnFloor, throwFloorError, setDefaultOnFloor, updateSetOnFloor } from '$lib/server/services/deck-calibration/scanner-sets-floor';

export const GET: RequestHandler = async ({ params, locals }) => {
	if (!locals.user) error(401, 'Not authenticated');
	requirePermission(locals.user, 'manufacturing:read');

	await connectDB();
	const set = (await OpentronsScannerPositionSet.findById(params.id).lean()) as any;
	if (!set || set.archivedAt) error(404, 'Position set not found');
	return json(JSON.parse(JSON.stringify(set)));
};

export const PATCH: RequestHandler = async ({ params, locals, request }) => {
	if (!locals.user) error(401, 'Not authenticated');
	requirePermission(locals.user, 'manufacturing:write');

	const body = await request.json().catch(() => ({} as any));
	await connectDB();
	const existing = await OpentronsScannerPositionSet.findById(params.id);
	if (!existing) error(404, 'Position set not found');

	const updates: Record<string, unknown> = {};
	if (typeof body.title === 'string' && body.title.trim()) updates.title = body.title.trim();
	if (typeof body.notes === 'string') updates.notes = body.notes;
	if (body.pipetteMount === 'left' || body.pipetteMount === 'right') updates.pipetteMount = body.pipetteMount;
	if (typeof body.pipetteName === 'string') updates.pipetteName = body.pipetteName.trim() || undefined;
	if (typeof body.isDefault === 'boolean') updates.isDefault = body.isDefault;

	if (Object.keys(updates).length === 0) error(400, 'No updatable fields supplied');

	// The floor (Floor Write API wave 3): the default flag, then the other fields, through the API.
	if (onFloor()) {
		if (existing.archivedAt) error(404, 'Position set not found');
		if (typeof updates.title === 'string' && updates.title !== existing.title) {
			const dupe = await OpentronsScannerPositionSet.findOne({ robotId: existing.robotId, title: updates.title, _id: { $ne: existing._id } }).select('_id').lean();
			if (dupe) error(409, 'Title already in use for this robot');
		}
		const { isDefault, ...rest } = updates;
		try {
			if (typeof isDefault === 'boolean') await setDefaultOnFloor(String(existing._id), String(existing.robotId), isDefault);
			if (Object.keys(rest).length) await updateSetOnFloor(String(existing._id), { ...rest, updatedBy: { _id: locals.user._id, username: locals.user.username } });
		} catch (e) {
			throwFloorError(e);
		}
		await floorAuditRow({
			tableName: 'opentrons_scanner_position_sets',
			recordId: params.id,
			action: 'update',
			oldData: { title: existing.title, isDefault: existing.isDefault, notes: existing.notes, pipetteMount: existing.pipetteMount, pipetteName: existing.pipetteName },
			newData: updates
		});
		return json(JSON.parse(JSON.stringify(await OpentronsScannerPositionSet.findById(params.id).lean())));
	}

	if (updates.isDefault === true) {
		await OpentronsScannerPositionSet.updateMany(
			{ robotId: existing.robotId, isDefault: true, _id: { $ne: existing._id } },
			{ $set: { isDefault: false } }
		);
	}

	updates.updatedBy = { _id: locals.user._id, username: locals.user.username };

	const now = new Date();
	try {
		const updated = await OpentronsScannerPositionSet.findByIdAndUpdate(
			params.id,
			{ $set: updates },
			{ new: true }
		).lean();

		await AuditLog.create({
			_id: generateId(),
			tableName: 'opentrons_scanner_position_sets',
			recordId: params.id,
			action: 'update',
			oldData: { title: existing.title, isDefault: existing.isDefault, notes: existing.notes, pipetteMount: existing.pipetteMount, pipetteName: existing.pipetteName },
			newData: updates,
			changedAt: now,
			changedBy: locals.user.username
		});

		return json(JSON.parse(JSON.stringify(updated)));
	} catch (e: any) {
		if (e?.code === 11000) error(409, 'Title already in use for this robot');
		throw e;
	}
};

export const DELETE: RequestHandler = async ({ params, locals }) => {
	if (!locals.user) error(401, 'Not authenticated');
	requirePermission(locals.user, 'manufacturing:write');

	await connectDB();
	const existing = await OpentronsScannerPositionSet.findById(params.id).lean();
	if (!existing) error(404, 'Position set not found');

	// The floor (Floor Write API wave 3): Delete archives the set; nothing is removed.
	if (onFloor()) {
		try {
			await archiveSetOnFloor(params.id);
		} catch (e) {
			throwFloorError(e);
		}
		await floorAuditRow({ tableName: 'opentrons_scanner_position_sets', recordId: params.id, action: 'archive', oldData: { robotId: (existing as any).robotId, title: (existing as any).title, positionCount: (existing as any).positionCount } });
		return json({ ok: true });
	}

	await OpentronsScannerPositionSet.deleteOne({ _id: params.id });

	await AuditLog.create({
		_id: generateId(),
		tableName: 'opentrons_scanner_position_sets',
		recordId: params.id,
		action: 'delete',
		oldData: { robotId: existing.robotId, title: existing.title, positionCount: existing.positionCount },
		changedAt: new Date(),
		changedBy: locals.user.username
	});

	return json({ ok: true });
};

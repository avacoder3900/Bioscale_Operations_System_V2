/**
 * Scanner position sets — list / create.
 * GET  /api/scanner-position-sets?robotId=...
 * POST /api/scanner-position-sets
 *   { robotId, title, positionCount, isDefault?, pipetteMount?, pipetteName?, notes? }
 */

import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requirePermission } from '$lib/server/permissions';
import { connectDB, OpentronsScannerPositionSet, AuditLog, generateId } from '$lib/server/db';
import { floorAuditRow, onFloor } from '$lib/server/floor/api-write';
import { createSetOnFloor, floorRecordId, throwFloorError, setDefaultOnFloor } from '$lib/server/services/deck-calibration/scanner-sets-floor';

export const GET: RequestHandler = async ({ url, locals }) => {
	if (!locals.user) error(401, 'Not authenticated');
	requirePermission(locals.user, 'manufacturing:read');

	const robotId = url.searchParams.get('robotId')?.trim();
	await connectDB();

	// Archived sets (the floor's Delete, Floor Write API wave 3) are not listed.
	const query = robotId ? { robotId, archivedAt: null } : { archivedAt: null };
	const sets = await OpentronsScannerPositionSet.find(query)
		.sort({ isDefault: -1, title: 1 })
		.lean();
	return json({ sets: JSON.parse(JSON.stringify(sets)) });
};

export const POST: RequestHandler = async ({ request, locals }) => {
	if (!locals.user) error(401, 'Not authenticated');
	requirePermission(locals.user, 'manufacturing:write');

	const body = await request.json().catch(() => ({} as any));
	const robotId = body?.robotId?.trim();
	const title = body?.title?.trim();
	const positionCount = Number(body?.positionCount);
	const isDefault = !!body?.isDefault;
	const pipetteMount = body?.pipetteMount === 'right' ? 'right' : 'left';
	const pipetteName = body?.pipetteName?.toString().trim() || undefined;
	const notes = body?.notes?.toString() || undefined;

	if (!robotId) error(400, 'robotId required');
	if (!title) error(400, 'title required');
	if (!Number.isInteger(positionCount) || positionCount < 1 || positionCount > 96)
		error(400, 'positionCount must be an integer between 1 and 96');

	await connectDB();

	// The floor (Floor Write API wave 3): the set, then its default flag, through the API.
	if (onFloor()) {
		const dupe = await OpentronsScannerPositionSet.findOne({ robotId, title }).select('_id').lean();
		if (dupe) error(409, `A position set named "${title}" already exists for this robot`);
		const _id = floorRecordId();
		const now = new Date();
		const who = { _id: locals.user._id, username: locals.user.username };
		try {
			await createSetOnFloor({ _id, robotId, title, positionCount, positions: [], isDefault: false, pipetteMount, ...(pipetteName ? { pipetteName } : {}), ...(notes ? { notes } : {}), calibratedBy: who, calibratedAt: now, updatedBy: who });
			if (isDefault) await setDefaultOnFloor(_id, robotId, true);
		} catch (e) {
			throwFloorError(e);
		}
		await floorAuditRow({ tableName: 'opentrons_scanner_position_sets', recordId: _id, action: 'create', newData: { robotId, title, positionCount, isDefault, pipetteMount, pipetteName } });
		const created = await OpentronsScannerPositionSet.findById(_id).lean();
		return json(JSON.parse(JSON.stringify(created)), { status: 201 });
	}

	// If this set is being marked default, clear other defaults for the same robot.
	if (isDefault) {
		await OpentronsScannerPositionSet.updateMany(
			{ robotId, isDefault: true },
			{ $set: { isDefault: false } }
		);
	}

	const _id = generateId();
	const now = new Date();
	try {
		const set = await OpentronsScannerPositionSet.create({
			_id,
			robotId,
			title,
			positionCount,
			positions: [],
			isDefault,
			pipetteMount,
			pipetteName,
			notes,
			calibratedBy: { _id: locals.user._id, username: locals.user.username },
			calibratedAt: now,
			updatedBy: { _id: locals.user._id, username: locals.user.username }
		});

		await AuditLog.create({
			_id: generateId(),
			tableName: 'opentrons_scanner_position_sets',
			recordId: _id,
			action: 'create',
			newData: { robotId, title, positionCount, isDefault, pipetteMount, pipetteName },
			changedAt: now,
			changedBy: locals.user.username
		});

		return json(JSON.parse(JSON.stringify(set)), { status: 201 });
	} catch (e: any) {
		if (e?.code === 11000) error(409, `A position set named "${title}" already exists for this robot`);
		throw e;
	}
};

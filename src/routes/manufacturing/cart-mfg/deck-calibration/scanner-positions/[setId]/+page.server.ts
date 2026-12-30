/**
 * Teach panel for an OpentronsScannerPositionSet.
 *
 * Load: fetches the set + the robot it belongs to.
 * Actions: setDefault, rename, deleteSet — quick metadata edits. Per-slot
 * XYZ saves go through the JSON API (PUT /api/scanner-position-sets/...).
 */

import { redirect, fail, error as svelteError } from '@sveltejs/kit';
import {
	connectDB,
	OpentronsRobot,
	OpentronsScannerPositionSet,
	AuditLog,
	generateId
} from '$lib/server/db';
import { requirePermission } from '$lib/server/permissions';
import { floorAuditRow, onFloor } from '$lib/server/floor/api-write';
import { archiveSetOnFloor, floorErrorOf, setDefaultOnFloor, updateSetOnFloor } from '$lib/server/services/deck-calibration/scanner-sets-floor';
import type { PageServerLoad, Actions } from './$types';

export const config = { maxDuration: 60 };

// Scanner deviceId convention: ot2-<slot>-scanner (e.g., ot2-b07-scanner).
// Slot is encoded in the OpentronsRobot.name field as the trailing R-or-B
// + two digits token ("Robot 3 B07" → b07). Bridge daemons on each OT-2
// poll for triggers under this id, so getting it right is what makes
// Test Scan actually reach the scanner.
function deviceIdForRobot(robotName: string | undefined): string {
	const match = (robotName ?? '').match(/\b([A-Z]\d{2})\b/);
	const slot = match?.[1]?.toLowerCase();
	return slot ? `ot2-${slot}-scanner` : 'unknown-scanner';
}

export const load: PageServerLoad = async ({ locals, params }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'manufacturing:read');

	await connectDB();
	const set = (await OpentronsScannerPositionSet.findById(params.setId).lean()) as any;
	// An archived set (the floor's Delete, Floor Write API wave 3) is gone for the page.
	if (!set || set.archivedAt) svelteError(404, 'Position set not found');

	const robot = (await OpentronsRobot.findById(set.robotId)
		.select('_id name ip port robotSide robotModel')
		.lean()) as any;
	if (!robot) svelteError(404, 'Robot not found for this position set');

	return {
		set: JSON.parse(JSON.stringify(set)),
		robot: JSON.parse(JSON.stringify(robot)),
		defaultDeviceId: deviceIdForRobot(robot.name)
	};
};

export const actions: Actions = {
	setDefault: async ({ locals, params }) => {
		if (!locals.user) return fail(401, { error: 'Not signed in' });
		requirePermission(locals.user, 'manufacturing:write');

		await connectDB();
		const set = await OpentronsScannerPositionSet.findById(params.setId);
		if (!set) return fail(404, { error: 'Position set not found' });

		// The floor (Floor Write API wave 3): settings.setDefaultScannerPositionSet clears the others in the same call.
		if (onFloor()) {
			try {
				await setDefaultOnFloor(String(set._id), String(set.robotId), true);
			} catch (e) {
				const [status, error] = floorErrorOf(e);
				return fail(status, { error });
			}
			await floorAuditRow({ tableName: 'opentrons_scanner_position_sets', recordId: String(set._id), action: 'set_default', newData: { isDefault: true } });
			return { success: true };
		}

		await OpentronsScannerPositionSet.updateMany(
			{ robotId: set.robotId, isDefault: true, _id: { $ne: set._id } },
			{ $set: { isDefault: false } }
		);
		await OpentronsScannerPositionSet.updateOne(
			{ _id: set._id },
			{
				$set: {
					isDefault: true,
					updatedBy: { _id: locals.user._id, username: locals.user.username }
				}
			}
		);

		await AuditLog.create({
			_id: generateId(),
			tableName: 'opentrons_scanner_position_sets',
			recordId: set._id,
			action: 'set_default',
			newData: { isDefault: true },
			changedAt: new Date(),
			changedBy: locals.user.username
		});

		return { success: true };
	},

	rename: async ({ request, locals, params }) => {
		if (!locals.user) return fail(401, { error: 'Not signed in' });
		requirePermission(locals.user, 'manufacturing:write');

		const data = await request.formData();
		const title = data.get('title')?.toString().trim();
		if (!title) return fail(400, { error: 'title required' });

		await connectDB();
		const set = await OpentronsScannerPositionSet.findById(params.setId);
		if (!set) return fail(404, { error: 'Position set not found' });

		const oldTitle = set.title;
		// The floor (Floor Write API wave 3): settings.updateScannerPositionSet, after the same unique-title check.
		if (onFloor()) {
			const dupe = await OpentronsScannerPositionSet.findOne({ robotId: set.robotId, title, _id: { $ne: set._id } }).select('_id').lean();
			if (dupe) return fail(409, { error: 'Title already in use for this robot' });
			try {
				await updateSetOnFloor(String(set._id), { title, updatedBy: { _id: locals.user._id, username: locals.user.username } });
			} catch (e) {
				const [status, error] = floorErrorOf(e);
				return fail(status, { error });
			}
			await floorAuditRow({ tableName: 'opentrons_scanner_position_sets', recordId: String(set._id), action: 'rename', oldData: { title: oldTitle }, newData: { title } });
			return { success: true };
		}
		try {
			await OpentronsScannerPositionSet.updateOne(
				{ _id: set._id },
				{
					$set: {
						title,
						updatedBy: { _id: locals.user._id, username: locals.user.username }
					}
				}
			);
		} catch (e: any) {
			if (e?.code === 11000) return fail(409, { error: 'Title already in use for this robot' });
			throw e;
		}

		await AuditLog.create({
			_id: generateId(),
			tableName: 'opentrons_scanner_position_sets',
			recordId: set._id,
			action: 'rename',
			oldData: { title: oldTitle },
			newData: { title },
			changedAt: new Date(),
			changedBy: locals.user.username
		});

		return { success: true };
	},

	deleteSet: async ({ locals, params }) => {
		if (!locals.user) return fail(401, { error: 'Not signed in' });
		requirePermission(locals.user, 'manufacturing:write');

		await connectDB();
		const set = (await OpentronsScannerPositionSet.findById(params.setId).lean()) as any;
		if (!set) return fail(404, { error: 'Position set not found' });

		// The floor (Floor Write API wave 3): Delete archives the set (settings.archiveScannerPositionSet); nothing is removed.
		if (onFloor()) {
			try {
				await archiveSetOnFloor(params.setId);
			} catch (e) {
				const [status, error] = floorErrorOf(e);
				return fail(status, { error });
			}
			await floorAuditRow({ tableName: 'opentrons_scanner_position_sets', recordId: params.setId, action: 'archive', oldData: { robotId: set.robotId, title: set.title, positionCount: set.positionCount } });
			throw redirect(303, '/manufacturing/cart-mfg/deck-calibration/barcode-positions');
		}

		await OpentronsScannerPositionSet.deleteOne({ _id: params.setId });

		await AuditLog.create({
			_id: generateId(),
			tableName: 'opentrons_scanner_position_sets',
			recordId: params.setId,
			action: 'delete',
			oldData: { robotId: set.robotId, title: set.title, positionCount: set.positionCount },
			changedAt: new Date(),
			changedBy: locals.user.username
		});

		throw redirect(303, '/manufacturing/cart-mfg/deck-calibration/barcode-positions');
	}
};

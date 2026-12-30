/**
 * Single robot — Get / Update / Deactivate.
 * GET    /api/opentrons-lab/robots/:id
 * PATCH  /api/opentrons-lab/robots/:id
 * DELETE /api/opentrons-lab/robots/:id
 */

import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requirePermission } from '$lib/server/permissions';
import { getRobot } from '$lib/server/opentrons/proxy';
import { connectDB, OpentronsRobot } from '$lib/server/db';
// Floor Write API wave 3 (2026-12-11): on the floor, opentron.updateRobot; off it, as before.
import { floorWriteHttp, onFloor } from '$lib/server/opentrons/floor-writes';

export const GET: RequestHandler = async ({ params, locals }) => {
	if (!locals.user) error(401, 'Not authenticated');
	requirePermission(locals.user, 'manufacturing:read');

	const robot = await getRobot(params.id);
	if (!robot) error(404, 'Robot not found');
	return json(JSON.parse(JSON.stringify(robot)));
};

export const PATCH: RequestHandler = async ({ params, locals, request }) => {
	if (!locals.user) error(401, 'Not authenticated');
	requirePermission(locals.user, 'manufacturing:write');
	await connectDB();

	const body = await request.json();
	const allowedFields = ['name', 'ip', 'port', 'robotSide', 'legacyRobotId'];
	const updates: Record<string, unknown> = {};
	for (const field of allowedFields) {
		if (field in body) updates[field] = body[field];
	}

	if (onFloor()) {
		if (!Object.keys(updates).length) error(400, 'Nothing To Update');
		await floorWriteHttp('opentron.updateRobot', { target: { id: params.id }, data: { set: updates } });
		const fresh = await OpentronsRobot.findById(params.id).lean();
		if (!fresh) error(404, 'Robot not found');
		return json(JSON.parse(JSON.stringify(fresh)));
	}

	const updated = await OpentronsRobot.findByIdAndUpdate(
		params.id,
		{ $set: updates },
		{ new: true }
	).lean();

	if (!updated) error(404, 'Robot not found');
	return json(JSON.parse(JSON.stringify(updated)));
};

export const DELETE: RequestHandler = async ({ params, locals }) => {
	if (!locals.user) error(401, 'Not authenticated');
	requirePermission(locals.user, 'manufacturing:write');
	await connectDB();

	if (onFloor()) {
		await floorWriteHttp('opentron.updateRobot', { target: { id: params.id }, data: { set: { isActive: false } } });
		return json({ ok: true });
	}

	const result = await OpentronsRobot.findByIdAndUpdate(
		params.id,
		{ $set: { isActive: false } }
	).lean();

	if (!result) error(404, 'Robot not found');
	return json({ ok: true });
};

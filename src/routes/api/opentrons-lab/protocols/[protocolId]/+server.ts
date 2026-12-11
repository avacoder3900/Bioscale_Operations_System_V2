/**
 * GET    /api/opentrons-lab/protocols/:id — Protocol detail
 * PATCH  /api/opentrons-lab/protocols/:id — Update metadata
 * DELETE /api/opentrons-lab/protocols/:id — Soft-delete
 */
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { connectDB, OpentronProtocol } from '$lib/server/db';
import { requirePermission } from '$lib/server/permissions';
// Floor Write API wave 3 (2026-12-11): on the floor, opentron.updateProtocol; off it, as before.
import { floorWrite, FloorWriteError } from '$lib/server/floor/api-write';
import { floorWriteStatus, onFloor } from '$lib/server/opentrons/floor-writes';

/** One opentron.updateProtocol call; a refusal answers as this route's JSON error. */
async function floorUpdate(id: string, data: Record<string, unknown>): Promise<Response | null> {
	try {
		await floorWrite('opentron.updateProtocol', { target: { id }, data });
		return null;
	} catch (e) {
		if (e instanceof FloorWriteError) return json({ error: e.message }, { status: floorWriteStatus(e) });
		throw e;
	}
}

export const GET: RequestHandler = async ({ params, locals }) => {
	if (!locals.user) return json({ error: 'Unauthorized' }, { status: 401 });
	requirePermission(locals.user, 'manufacturing:read');

	await connectDB();
	const protocol = await OpentronProtocol.findById(params.protocolId).lean();
	if (!protocol) return json({ error: 'Not found' }, { status: 404 });

	return json({ data: JSON.parse(JSON.stringify(protocol)) });
};

export const PATCH: RequestHandler = async ({ params, request, locals }) => {
	if (!locals.user) return json({ error: 'Unauthorized' }, { status: 401 });
	requirePermission(locals.user, 'manufacturing:write');

	await connectDB();
	const body = await request.json();
	const allowed = ['protocolName', 'description', 'processType', 'tags'];
	const update: Record<string, unknown> = { lastModifiedBy: locals.user.username };
	for (const key of allowed) {
		if (body[key] !== undefined) update[key] = body[key];
	}

	if (onFloor()) {
		const { lastModifiedBy: _by, ...data } = update;
		const refused = await floorUpdate(params.protocolId, data);
		if (refused) return refused;
		const fresh = await OpentronProtocol.findById(params.protocolId).lean();
		if (!fresh) return json({ error: 'Not found' }, { status: 404 });
		return json({ data: JSON.parse(JSON.stringify(fresh)) });
	}

	const protocol = await OpentronProtocol.findByIdAndUpdate(
		params.protocolId,
		{ $set: update },
		{ new: true }
	).lean();

	if (!protocol) return json({ error: 'Not found' }, { status: 404 });
	return json({ data: JSON.parse(JSON.stringify(protocol)) });
};

export const DELETE: RequestHandler = async ({ params, locals }) => {
	if (!locals.user) return json({ error: 'Unauthorized' }, { status: 401 });
	requirePermission(locals.user, 'manufacturing:write');

	await connectDB();
	if (onFloor()) return (await floorUpdate(params.protocolId, { isActive: false })) ?? json({ success: true });

	const protocol = await OpentronProtocol.findByIdAndUpdate(
		params.protocolId,
		{ $set: { isActive: false, lastModifiedBy: locals.user.username } },
		{ new: true }
	).lean();

	if (!protocol) return json({ error: 'Not found' }, { status: 404 });
	return json({ success: true });
};

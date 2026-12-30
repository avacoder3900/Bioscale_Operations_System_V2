/**
 * KBV2 — memo → kanban (branch test/kanban-v2).
 *
 *   { action: 'parse', transcript, source, recordedAt? } → proposed plan
 *   { action: 'apply', memoId, plan? }                   → per-operation results
 *   { action: 'discard', memoId }
 *
 * Audio never reaches this endpoint: the page sends recordings/uploads to the
 * existing /api/agent/transcribe (Whisper, daily cap, cost log) and posts the
 * resulting text here.
 */
import { json } from '@sveltejs/kit';
import { connectDB } from '$lib/server/db';
import { requirePermission } from '$lib/server/permissions';
import { parseMemo, applyMemo, discardMemo, MemoError, type MemoSource } from '$lib/server/kanban/memo';
import type { Actor } from '$lib/server/kanban/people-board';
import type { RequestHandler } from './$types';

const SOURCES: MemoSource[] = ['voice', 'upload', 'text'];

export const POST: RequestHandler = async ({ request, locals }) => {
	if (!locals.user) return json({ error: 'Unauthorized' }, { status: 401 });
	requirePermission(locals.user, 'kanban:write');
	await connectDB();

	const body = await request.json().catch(() => null);
	if (!body || typeof body.action !== 'string') return json({ error: 'Missing action' }, { status: 400 });
	const actor: Actor = { _id: String(locals.user._id), username: locals.user.username, via: 'ui' };

	try {
		if (body.action === 'parse') {
			const recordedAt = typeof body.recordedAt === 'string' ? new Date(body.recordedAt) : undefined;
			return json(
				await parseMemo({
					transcript: String(body.transcript ?? ''),
					source: SOURCES.includes(body.source) ? body.source : 'text',
					recordedAt,
					submitter: { _id: actor._id, username: actor.username }
				})
			);
		}
		if (body.action === 'apply') {
			if (!body.memoId) return json({ error: 'Missing memoId' }, { status: 400 });
			return json(await applyMemo(String(body.memoId), actor, body.plan));
		}
		if (body.action === 'discard') {
			if (!body.memoId) return json({ error: 'Missing memoId' }, { status: 400 });
			return json(await discardMemo(String(body.memoId), actor));
		}
		return json({ error: `Unknown action '${body.action}'` }, { status: 400 });
	} catch (e) {
		if (e instanceof MemoError) return json({ error: e.message, errorClass: e.errorClass }, { status: e.status });
		throw e;
	}
};

export const config = { maxDuration: 120 };

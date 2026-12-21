/**
 * KBV2 — memo → kanban for machine callers (MCP tool kanban_memo: a voice
 * memo spoken to Claude in the phone app).
 *
 *   POST { memo, actor, recordedAt?, preview? }
 *
 * Same parser and same apply path as the People board's Memo panel
 * (src/lib/server/kanban/memo.ts). By default the plan is applied straight
 * away — there is no review screen on a phone call; `preview: true` returns
 * the plan without writing any task. `actor` is the human the memo belongs
 * to and every write is made as that user, so the kanban gates (replenish
 * permission, DoR, WIP limits) apply to them exactly as on the board.
 */
import { json, error } from '@sveltejs/kit';
import { connectDB, User } from '$lib/server/db';
import { requireAgentApiKey } from '$lib/server/api-auth';
import { parseMemo, applyMemo, MemoError } from '$lib/server/kanban/memo';
import type { Actor } from '$lib/server/kanban/people-board';
import type { RequestHandler } from './$types';

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const POST: RequestHandler = async ({ request }) => {
	requireAgentApiKey(request);
	await connectDB();

	const body = await request.json().catch(() => null);
	const memo = typeof body?.memo === 'string' ? body.memo.trim() : '';
	if (!memo) throw error(400, 'memo is required');
	const name = typeof body?.actor === 'string' ? body.actor.trim() : '';
	if (!name) throw error(400, 'actor is required');
	const user: any = await User.findOne({ username: new RegExp(`^${escapeRegex(name)}$`, 'i'), isActive: { $ne: false } })
		.select('_id username')
		.lean();
	if (!user) throw error(404, `No active user '${name}'`);
	const actor: Actor = { _id: String(user._id), username: user.username, via: 'mcp' };

	const recordedAt = typeof body.recordedAt === 'string' ? new Date(body.recordedAt) : undefined;

	try {
		const parsed = await parseMemo({
			transcript: memo,
			source: 'mcp',
			recordedAt,
			submitter: { _id: actor._id, username: actor.username }
		});
		if (body.preview === true) {
			return json({ success: true, data: { applied: false, memoId: parsed.memoId, memoDate: parsed.memoDate, plan: parsed.plan } });
		}
		const applied = await applyMemo(parsed.memoId, actor);
		return json({
			success: true,
			data: {
				applied: true,
				memoId: parsed.memoId,
				memoDate: parsed.memoDate,
				summary: parsed.plan.summary,
				speaker: parsed.plan.speaker ?? actor.username,
				results: applied.results,
				unresolved: applied.unresolved
			}
		});
	} catch (e) {
		if (e instanceof MemoError) throw error(e.status, e.message);
		throw e;
	}
};

export const config = { maxDuration: 120 };

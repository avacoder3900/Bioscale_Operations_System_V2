/**
 * KBV2 — memo → kanban for machine callers (a voice memo spoken to Claude in
 * the phone app, through the MCP tools kanban_my_tasks and kanban_memo).
 *
 *   GET  ?person=<username>       what a caller needs to write a plan: team,
 *                                 tags, projects, open tasks, step ids, and
 *                                 `list` — that person's daily list (ListItems)
 *   POST { memo, actor, changes, recordedAt?, preview? }
 *                                 `changes` is the plan the caller wrote from
 *                                 what the person said. No Anthropic API call
 *                                 is made: the caller already did the reading.
 *   POST { memo, actor, recordedAt?, preview? }
 *                                 no `changes`: BIMS parses the memo itself
 *                                 (needs ANTHROPIC_API_KEY with credit).
 *
 * Same sanitizing and same apply path as the People board's Memo panel
 * (src/lib/server/kanban/memo.ts). By default the plan is applied straight
 * away — there is no review screen on a phone call; `preview: true` returns
 * the plan without writing any task. `actor` is the human the memo belongs
 * to and every write is made as that user through the list service. There are
 * no gates (hub PRD 05).
 */
import { json, error } from '@sveltejs/kit';
import { connectDB, User } from '$lib/server/db';
import { requireAgentApiKey } from '$lib/server/api-auth';
import { parseMemo, recordPlan, previewPlan, memoBoard, applyMemo, MemoError } from '$lib/server/kanban/memo';
import type { Actor } from '$lib/server/kanban/people-board';
import { personList } from '$lib/server/kanban/list-tools';
import type { RequestHandler } from './$types';

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const GET: RequestHandler = async ({ request, url }) => {
	requireAgentApiKey(request);
	await connectDB();
	try {
		// Hub PRD 05 §6.3 (kanban_my_tasks): the person's daily list — ListItems in list
		// order, with list statuses — beside the memo board (step ids for kanban_memo).
		const person = url.searchParams.get('person');
		const board = await memoBoard(person);
		return json({ success: true, data: { ...board, ...(await personList(board.person)) } });
	} catch (e) {
		if (e instanceof MemoError) throw error(e.status, e.message);
		throw e;
	}
};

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

	const callerPlan = body.changes && typeof body.changes === 'object' ? body.changes : null;

	try {
		if (callerPlan && body.preview === true) {
			const checked = await previewPlan(callerPlan);
			return json({ success: true, data: { applied: false, plan: checked.plan, taskLabels: checked.taskLabels } });
		}
		const input = { transcript: memo, source: 'mcp' as const, recordedAt, submitter: { _id: actor._id, username: actor.username } };
		const parsed = callerPlan ? await recordPlan({ ...input, plan: callerPlan }) : await parseMemo(input);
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

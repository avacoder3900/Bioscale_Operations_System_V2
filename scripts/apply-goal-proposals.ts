/**
 * Hub PRD 22 R18 — create the first goals from a reviewed file and put tasks under them.
 *
 * No goal is ever created automatically: a person reviews the proposals, and this
 * script applies the file they approved, acting as that person. The reviewer must be
 * a manager (list:manage or an admin); every write goes through the goals service,
 * so the audit log names them.
 *
 * The file is JSON, either a list or `{ "reviewer": "<username>", "goals": [...] }`:
 *   [{ "title": "Build wax filling system", "output": "…", "owner": "<username>",
 *      "horizon": "now" | "next" | "later", "taskIds": ["<id or TASK-123>", …], "order": 1 }]
 * `order` is the goal's place inside its distance, lowest first (optional).
 *
 * Dry run by default; APPLY=1 writes. Refuses a database that is not on localhost /
 * 127.0.0.1 unless --allow-remote is passed. Safe to run twice: an open goal with the
 * same title is reused (its title, owner and distance are left as they are), and a
 * task already under its goal is left alone.
 *
 *   npx tsx --tsconfig tsconfig.json scripts/apply-goal-proposals.ts proposals.json --reviewer=jacob
 *   APPLY=1 npx tsx --tsconfig tsconfig.json scripts/apply-goal-proposals.ts proposals.json --reviewer=jacob
 */
import * as dotenv from 'dotenv';
dotenv.config({ quiet: true } as any);
import { readFileSync } from 'node:fs';
import mongoose from 'mongoose';
import { connectDB, Goal, KanbanTask, User } from '../src/lib/server/db';
import { hostsOf, isLocalHost, isLocalUri } from '../src/lib/server/routine/local-uri';
import { registerHooks } from 'node:module';
import { HORIZONS, isHorizon, type Horizon } from '../src/lib/shared/goals';

// The services read settings through SvelteKit's `$env/dynamic/private`, which only exists inside the app.
// Outside it, the same values come from the process environment.
registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '$env/dynamic/private') return { url: 'data:text/javascript,export const env = process.env;', shortCircuit: true };
		return nextResolve(specifier, context);
	}
});

type Proposal = { title: string; output?: string | null; owner: string; horizon?: Horizon; taskIds?: string[]; order?: number };

const args = process.argv.slice(2);
const APPLY = process.env.APPLY === '1';
const ALLOW_REMOTE = args.includes('--allow-remote');
const reviewerArg = args.find((a) => a.startsWith('--reviewer='))?.split('=')[1];
const file = args.find((a) => !a.startsWith('--'));
const unknown = args.filter((a) => a.startsWith('--') && a !== '--allow-remote' && !a.startsWith('--reviewer='));

const same = (a: unknown, b: unknown) => String(a ?? '').replace(/\s+/g, ' ').trim().toLowerCase() === String(b ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

async function main() {
	if (unknown.length) throw new Error(`Unknown option: ${unknown.join(' ')}`);
	if (!file) throw new Error('Usage: apply-goal-proposals.ts <file.json> --reviewer=<username> [--allow-remote]   (APPLY=1 to write)');
	const raw = JSON.parse(readFileSync(file, 'utf8'));
	const proposals: Proposal[] = Array.isArray(raw) ? raw : raw?.goals;
	const reviewerName = reviewerArg ?? (Array.isArray(raw) ? undefined : raw?.reviewer);
	if (!Array.isArray(proposals) || !proposals.length) throw new Error('The file holds no goals.');
	if (!reviewerName) throw new Error('Name the reviewer: --reviewer=<username>, or "reviewer" in the file.');

	const uri = process.env.MONGODB_URI ?? '';
	if (!uri) throw new Error('MONGODB_URI is not set.');
	const local = isLocalUri(uri);
	if (!local && !ALLOW_REMOTE) {
		throw new Error(`REFUSED: this database is on ${hostsOf(uri).join(', ') || 'an unknown host'}, not on localhost / 127.0.0.1. Pass --allow-remote if that is really what you want.`);
	}
	const { actorIsManager } = await import('../src/lib/server/list/service');
	const { attachTasks, createGoal, reorderGoals } = await import('../src/lib/server/goals/service');
	await connectDB();
	const conn = mongoose.connection;
	if (!ALLOW_REMOTE && !isLocalHost(conn.host)) throw new Error(`REFUSED: connected to ${conn.host}.`);
	console.log(`database: ${conn.host}/${conn.db!.databaseName} (${local ? 'local' : 'REMOTE'})   mode: ${APPLY ? 'APPLY' : 'dry run'}`);

	const users = (await User.find({ isActive: { $ne: false } }).select('_id username').lean()) as any[];
	const userByName = new Map(users.map((u) => [String(u.username).toLowerCase(), { _id: String(u._id), username: String(u.username) }]));
	const reviewer = userByName.get(String(reviewerName).toLowerCase());
	if (!reviewer) throw new Error(`Reviewer '${reviewerName}' is not an active user.`);
	if (!(await actorIsManager(reviewer))) throw new Error(`Reviewer '${reviewer.username}' is not a manager (list:manage or admin). Only management creates goals.`);
	console.log(`acting as: ${reviewer.username}`);

	// Check the whole file before anything is written.
	const problems: string[] = [];
	const plan: { p: Proposal; owner: { _id: string; username: string }; horizon: Horizon; taskIds: string[] }[] = [];
	for (const [i, p] of proposals.entries()) {
		const where = `goal ${i + 1} (${String(p?.title ?? '').slice(0, 40) || 'no title'})`;
		if (!p || typeof p.title !== 'string' || !p.title.trim()) problems.push(`${where}: no title`);
		const owner = userByName.get(String(p?.owner ?? '').toLowerCase());
		if (!owner) problems.push(`${where}: owner '${p?.owner}' is not an active user`);
		const horizon: Horizon = p?.horizon ?? 'next';
		if (!isHorizon(horizon)) problems.push(`${where}: horizon must be one of ${HORIZONS.join(', ')}`);
		if (horizon === 'now' && !String(p?.output ?? '').trim()) problems.push(`${where}: a Now goal needs an output`);
		const taskIds: string[] = [];
		for (const ref of Array.isArray(p?.taskIds) ? p.taskIds : []) {
			const key = String(ref).trim();
			const t: any = (await KanbanTask.findById(key).select('_id').lean()) ?? (await KanbanTask.findOne({ trackingNumber: key.toUpperCase() }).select('_id').lean());
			if (!t) problems.push(`${where}: task '${key}' not found`);
			else taskIds.push(String(t._id));
		}
		if (owner && isHorizon(horizon)) plan.push({ p, owner, horizon, taskIds });
	}
	const titles = proposals.map((p) => String(p?.title ?? '').replace(/\s+/g, ' ').trim().toLowerCase());
	for (const t of new Set(titles)) if (t && titles.filter((x) => x === t).length > 1) problems.push(`the title '${t}' appears more than once`);
	if (problems.length) {
		for (const m of problems) console.error(`  problem: ${m}`);
		throw new Error(`${problems.length} problem(s) in the file. Nothing was written.`);
	}

	const open = (await Goal.find({ status: 'open' }).select('number title horizon').lean()) as any[];
	let created = 0;
	let reused = 0;
	let attached = 0;
	const ordered: { id: string; horizon: Horizon; order: number }[] = [];
	for (const { p, owner, horizon, taskIds } of plan) {
		const existing = open.find((g) => same(g.title, p.title));
		let goalId: string | null = existing ? String(existing._id) : null;
		let goalHorizon: Horizon = existing ? existing.horizon : horizon;
		if (existing) {
			reused++;
			console.log(`  keep     ${existing.number ?? existing._id}  ${existing.title}`);
		} else {
			created++;
			console.log(`  ${APPLY ? 'create' : 'would create'}  [${horizon}] ${p.title.trim()}  (owner ${owner.username})`);
			if (APPLY) {
				const goal = await createGoal({ title: p.title, output: p.output ?? null, ownerId: owner._id, horizon }, reviewer);
				goalId = goal.id;
				goalHorizon = goal.horizon;
				console.log(`           ${goal.number}`);
			}
		}
		const already = goalId ? new Set(((await KanbanTask.find({ goalId }).select('_id').lean()) as any[]).map((t) => String(t._id))) : new Set<string>();
		const fresh = taskIds.filter((id) => !already.has(id));
		attached += fresh.length;
		if (taskIds.length) console.log(`           ${APPLY ? 'attach' : 'would attach'} ${fresh.length} task(s)${taskIds.length - fresh.length ? `, ${taskIds.length - fresh.length} already there` : ''}`);
		if (APPLY && goalId && fresh.length) await attachTasks(goalId, fresh, reviewer);
		if (goalId && typeof p.order === 'number' && !existing) ordered.push({ id: goalId, horizon: goalHorizon, order: p.order });
	}
	if (APPLY) {
		for (const h of HORIZONS) {
			const ids = ordered.filter((o) => o.horizon === h).sort((a, b) => a.order - b.order).map((o) => o.id);
			if (ids.length) await reorderGoals(h, ids, reviewer);
		}
	}
	console.log(`${APPLY ? 'done' : 'dry run'}: ${created} goal(s) ${APPLY ? 'created' : 'to create'}, ${reused} already there, ${attached} task(s) ${APPLY ? 'attached' : 'to attach'}.`);
	if (!APPLY) console.log('Nothing was written. Run again with APPLY=1 to write.');
}

main()
	.catch((e) => {
		console.error(e instanceof Error ? e.message : e);
		process.exitCode = 1;
	})
	.finally(() => mongoose.disconnect());

/** Onboarding goals and practice sprints — the Mongo side (hub PRD 14 §5 D2). Rules: goals-logic.ts. */
import { connectDB, User, KanbanTask, AuditLog, generateId } from '$lib/server/db';
import { createListItem, loadHolding, type ListItem } from '$lib/server/list/service';
import { applyGoalSave, cleanEstimateDays, cleanGoalText, PRACTICE_TAG, type GoalField, type GoalText } from './goals-logic.js';

type Actor = { _id: string; username: string };

export class GoalsError extends Error {
	status: number;
	constructor(message: string, status = 400) {
		super(message);
		this.status = status;
	}
}

export type GoalsPerson = { _id: string; username: string; displayName: string | null };
export type GoalsView = GoalText & { updatedAt: string | null; revisions: (GoalText & { id: string; savedAt: string; savedBy: string })[] };
export type PracticeSprint = { id: string; trackingNumber: string | null; title: string; listStatus: string; estimateDays: number | null };

const nameOf = (u: any): string | null => [u.firstName, u.lastName].filter(Boolean).join(' ').trim() || null;
const iso = (d: unknown): string | null => (d ? new Date(d as string).toISOString() : null);

/** An active person by user id or username (the page address may carry either). */
export async function findGoalsPerson(idOrUsername: string): Promise<GoalsPerson | null> {
	await connectDB();
	const key = String(idOrUsername ?? '').trim();
	if (!key) return null;
	const u: any =
		(await User.findById(key).select('_id username firstName lastName isActive').lean()) ??
		(await User.findOne({ username: key.toLowerCase() }).select('_id username firstName lastName isActive').lean());
	if (!u || u.isActive === false) return null;
	return { _id: String(u._id), username: String(u.username), displayName: nameOf(u) };
}

function viewOf(goals: any): GoalsView {
	return {
		...cleanGoalText(goals),
		updatedAt: iso(goals?.updatedAt),
		revisions: ((goals?.revisions ?? []) as any[])
			.map((r) => ({ id: String(r._id ?? ''), ...cleanGoalText(r), savedAt: iso(r.savedAt) ?? '', savedBy: String(r.savedBy ?? '') }))
			.reverse() // newest first
	};
}

export async function loadGoals(userId: string): Promise<GoalsView> {
	await connectDB();
	const u: any = await User.findById(userId).select('goals').lean();
	return viewOf(u?.goals);
}

/** Save a person's own goals. A save that changes nothing adds no revision. */
export async function saveGoals(userId: string, input: Partial<Record<GoalField, unknown>>, actor: Actor): Promise<{ goals: GoalsView; changed: boolean }> {
	await connectDB();
	const u: any = await User.findById(userId).select('goals isActive').lean();
	if (!u || u.isActive === false) throw new GoalsError('Person not found.', 404);
	const next = applyGoalSave(u.goals, input, actor.username, new Date(), generateId);
	if (!next) return { goals: viewOf(u.goals), changed: false };
	// strict: false so a dev server still holding the user model from before `goals` existed saves it too.
	await User.updateOne({ _id: userId }, { $set: { goals: next } }, { strict: false });
	await AuditLog.create({
		_id: generateId(),
		tableName: 'users',
		recordId: String(userId),
		action: 'UPDATE',
		oldData: { goals: u.goals ? cleanGoalText(u.goals) : null },
		newData: { goals: cleanGoalText(next) },
		reason: 'Goals saved',
		changedBy: actor.username,
		changedAt: new Date()
	});
	return { goals: viewOf(next), changed: true };
}

/** A person's practice sprints: normal list items tagged `practice`, open ones first. */
export async function loadPracticeSprints(userId: string): Promise<PracticeSprint[]> {
	await connectDB();
	const rows = (await KanbanTask.find({ 'assignee._id': userId, tags: PRACTICE_TAG, archived: { $ne: true }, listStatus: { $ne: 'dropped' } })
		.select('trackingNumber title listStatus estimateDays createdAt')
		.sort({ createdAt: -1 })
		.limit(50)
		.lean()) as any[];
	const closed = (s: string) => (s === 'done' ? 1 : 0);
	return rows
		.map((t) => ({ id: String(t._id), trackingNumber: t.trackingNumber ?? null, title: String(t.title), listStatus: String(t.listStatus ?? 'on_list'), estimateDays: t.estimateDays ?? null }))
		.sort((a, b) => closed(a.listStatus) - closed(b.listStatus));
}

/** A practice sprint is a normal list item with the `practice` tag and an estimate. Nothing else. */
export async function addPracticeSprint(userId: string, input: { title?: unknown; estimateDays?: unknown }, actor: Actor): Promise<ListItem> {
	const estimateDays = cleanEstimateDays(input.estimateDays);
	if (estimateDays === null) throw new GoalsError('Give an estimate in days, for example 0.5.');
	const title = String(input.title ?? '').trim();
	if (!title) throw new GoalsError('Say what the practice is.');
	const item = await createListItem({ title, assigneeId: userId, tags: [PRACTICE_TAG], source: 'goals' }, actor);
	await KanbanTask.updateOne({ _id: item.id }, { $set: { estimateDays } });
	return item;
}

export type GrowthRow = { person: GoalsPerson; growth: string; updatedAt: string | null };

/** Admin view: everyone's "want to grow in", and the open holding items to compare them with by eye. */
export async function loadGrowthOverview(): Promise<{ people: GrowthRow[]; holding: { id: string; trackingNumber: string | null; title: string; description: string | null; tags: string[] }[] }> {
	await connectDB();
	const [users, holding] = await Promise.all([
		User.find({ isActive: { $ne: false }, username: { $ne: 'voicenotes' } })
			.select('_id username firstName lastName goals.growth goals.updatedAt')
			.sort({ username: 1 })
			.lean() as Promise<any[]>,
		loadHolding()
	]);
	const people = users
		.map((u) => ({ person: { _id: String(u._id), username: String(u.username), displayName: nameOf(u) }, growth: String(u.goals?.growth ?? '').trim(), updatedAt: iso(u.goals?.updatedAt) }))
		.sort((a, b) => (a.growth ? 0 : 1) - (b.growth ? 0 : 1) || a.person.username.localeCompare(b.person.username));
	return {
		people,
		holding: holding.filter((i) => !i.routine).map((i) => ({ id: i.id, trackingNumber: i.trackingNumber, title: i.title, description: i.description, tags: i.tags }))
	};
}

/**
 * Weekly newsletter (hub PRD 14 §7): reading the week from the database,
 * writing the draft, editing it and publishing it. The only writer of the
 * `newsletters` collection.
 *
 * Reads voice_memos, planning_documents, kanban_tasks and daily_syntheses (the
 * nightly summaries, hub PRD 18 R24) and nothing else. It
 * never reads subjects, app users, sessions, users or integrations.
 *
 * One model call per issue when a key is set. Without a key, or when the call
 * fails, the issue is the plain listing from gather.ts and the reason is kept
 * on the record (`llmError`) — generating never fails because of the model.
 */
import { connectDB, generateId, AuditLog, DailySynthesis, KanbanTask, Newsletter, PlanningDocument, VoiceMemo } from '$lib/server/db';
import { addDays, isDay, labDay } from '$lib/server/voice-memos/checkin';
import { renderDigestMarkdown } from '$lib/server/voice-memos/markdown';
import { buildMaterial, counts, fallbackMarkdown, isEmpty, issueTitle, weekRange, type Material } from './gather';
import { renderIssue, writeIssue } from './llm';

export type Actor = { _id: string; username: string };
export type NewsletterErrorCode = 'NOT_FOUND' | 'PUBLISHED' | 'INVALID_INPUT';
export class NewsletterError extends Error {
	constructor(
		public code: NewsletterErrorCode,
		message: string
	) {
		super(message);
	}
}
export const STATUS_FOR: Record<NewsletterErrorCode, number> = { NOT_FOUND: 404, PUBLISHED: 409, INVALID_INPUT: 400 };

export const MAX_MARKDOWN_CHARS = 60000;

async function audit(recordId: string, actor: Actor, action: string, newData: Record<string, unknown>) {
	await AuditLog.create({
		_id: generateId(),
		tableName: 'newsletters',
		recordId,
		action,
		newData: { ...newData, actorId: actor._id },
		changedBy: actor.username,
		changedAt: new Date()
	});
}

/** The week's records, sorted into material. `day` is any day in the week (default: today in lab time). */
export async function loadWeekMaterial(day?: string): Promise<Material> {
	await connectDB();
	const { week, weekEnd } = weekRange(day ?? labDay(new Date()));
	// A day on each side covers the lab-day cutoff and the time zone; buildMaterial keeps exactly the week.
	const from = new Date(`${addDays(week, -1)}T00:00:00Z`);
	const to = new Date(`${addDays(weekEnd, 2)}T23:59:59Z`);
	const between = { $gte: from, $lte: to };

	const [memos, plans, doneTasks, openTasks, dailySummaries] = await Promise.all([
		VoiceMemo.find({ recordedAt: between, kind: { $in: ['eod', 'meeting', 'experiment'] }, sourceDeletedAt: null })
			.select('_id kind speaker needsPerson title restTitle transcript experimentRef recordedAt sourceDeletedAt parts')
			.lean(),
		PlanningDocument.find({ status: 'active', $or: [{ finalizedAt: between }, { createdAt: between }] })
			.select('_id title version context goal deliverable steps status authoredBy finalizedAt finalizedBy createdAt')
			.lean(),
		KanbanTask.find({ $and: [{ $or: [{ listStatus: 'done' }, { status: 'done' }] }, { $or: [{ completedDate: between }, { statusChangedAt: between }] }] })
			.select('_id trackingNumber title description dor.deliverable assignee project status listStatus completedDate statusChangedAt routine review estimateDays actualDays')
			.lean(),
		KanbanTask.find({
			archived: { $ne: true },
			status: { $nin: ['done', 'declined'] },
			listStatus: { $nin: ['done', 'dropped'] },
			$or: [{ dueDate: { $gte: from, $lte: new Date(`${addDays(weekEnd, 16)}T00:00:00Z`) } }, { listStatus: 'doing' }, { status: 'wip' }]
		})
			.select('_id trackingNumber title description assignee tags status listStatus dueDate listPriority routine review')
			.lean(),
		// Hub PRD 18 R24: the nightly summaries a model wrote for the days of this week (not skipped days, not plain counts).
		DailySynthesis.find({ day: { $gte: week, $lte: weekEnd }, status: { $ne: 'skipped' }, mode: 'ai' }).select('day summary.headline summary.decisions summary.byGoal').lean()
	]);
	return buildMaterial(week, { memos, plans, doneTasks, openTasks, dailySummaries });
}

export function serialize(n: any, withBody = false) {
	return {
		id: String(n._id),
		week: n.week,
		weekEnd: n.weekEnd,
		title: n.title,
		status: n.status as 'draft' | 'published',
		generatedAt: n.generatedAt ? new Date(n.generatedAt).toISOString() : null,
		generatedBy: n.generatedBy ?? null,
		llmUsed: !!n.llmUsed,
		llmError: n.llmError ?? null,
		counts: n.counts ?? null,
		editedAt: n.editedAt ? new Date(n.editedAt).toISOString() : null,
		editedBy: n.editedBy ?? null,
		publishedAt: n.publishedAt ? new Date(n.publishedAt).toISOString() : null,
		publishedBy: n.publishedBy ?? null,
		sourceCount: (n.sources ?? []).length,
		...(withBody
			? {
					markdown: n.markdown ?? '',
					html: renderDigestMarkdown(n.markdown ?? ''),
					sources: (n.sources ?? []).map((s: any) => ({ ref: s.ref, kind: s.kind, id: s.id, label: s.label, href: s.href }))
				}
			: {})
	};
}

/**
 * Write (or rewrite) the draft for a week. A published issue is never
 * overwritten. Returns the stored draft.
 */
export async function generateNewsletter(input: { week?: string | null; actor: Actor; trigger: 'cron' | 'manual' }) {
	if (input.week != null && input.week !== '' && !isDay(input.week)) throw new NewsletterError('INVALID_INPUT', 'Week must be a date like 2026-12-28.');
	await connectDB();
	const material = await loadWeekMaterial(input.week || undefined);
	const existing: any = await Newsletter.findOne({ week: material.week }).select('_id status').lean();
	if (existing?.status === 'published') throw new NewsletterError('PUBLISHED', 'This week is already published. A published issue is not rewritten.');

	let markdown: string;
	let llmUsed = false;
	let model: string | null = null;
	let llmError: string | null = null;
	if (isEmpty(material)) {
		markdown = fallbackMarkdown(material, 'nothing was recorded this week');
	} else if (!process.env.ANTHROPIC_API_KEY) {
		llmError = 'No model key is set, so no summary was written.';
		markdown = fallbackMarkdown(material, 'no summary was written');
	} else {
		try {
			const written = await writeIssue(material);
			markdown = renderIssue(written.issue, material);
			llmUsed = true;
			model = written.model;
		} catch (e) {
			llmError = (e instanceof Error ? e.message : String(e)).slice(0, 500);
			console.error(`[NEWSLETTER] ${material.week} model call failed: ${llmError}`);
			markdown = fallbackMarkdown(material, 'the summary could not be written');
		}
	}

	const now = new Date();
	const fields = {
		week: material.week,
		weekEnd: material.weekEnd,
		title: issueTitle(material.week),
		markdown,
		sources: material.sources,
		status: 'draft',
		generatedAt: now,
		generatedBy: input.actor.username,
		trigger: input.trigger,
		llmUsed,
		model,
		llmError,
		counts: counts(material),
		editedAt: null,
		editedBy: null
	};
	const id = existing?._id ?? generateId();
	const doc = await Newsletter.findOneAndUpdate(
		{ _id: id, status: { $ne: 'published' } },
		{ $set: fields, $setOnInsert: { _id: id } },
		{ upsert: !existing, new: true }
	).lean();
	if (!doc) throw new NewsletterError('PUBLISHED', 'This week is already published. A published issue is not rewritten.');
	await audit(String(id), input.actor, existing ? 'UPDATE' : 'INSERT', { week: material.week, status: 'draft', trigger: input.trigger, llmUsed, llmError, counts: fields.counts });
	return serialize(doc, true);
}

/** Change the text of a draft. A published issue cannot be edited. */
export async function editDraft(id: string, markdown: unknown, actor: Actor) {
	if (typeof markdown !== 'string' || !markdown.trim()) throw new NewsletterError('INVALID_INPUT', 'The newsletter text cannot be empty.');
	if (markdown.length > MAX_MARKDOWN_CHARS) throw new NewsletterError('INVALID_INPUT', `The newsletter text is too long (${markdown.length} characters; the most is ${MAX_MARKDOWN_CHARS}).`);
	await connectDB();
	const doc = await Newsletter.findOneAndUpdate(
		{ _id: id, status: 'draft' },
		{ $set: { markdown: markdown.replace(/\r\n?/g, '\n'), editedAt: new Date(), editedBy: actor.username } },
		{ new: true }
	).lean();
	if (!doc) throw await missingOrPublished(id);
	await audit(id, actor, 'UPDATE', { edited: true, chars: markdown.length });
	return serialize(doc, true);
}

/** Draft → published. Done by a signed-in admin; nothing is sent anywhere. */
export async function publishNewsletter(id: string, actor: Actor) {
	await connectDB();
	const doc = await Newsletter.findOneAndUpdate(
		{ _id: id, status: 'draft' },
		{ $set: { status: 'published', publishedAt: new Date(), publishedBy: actor.username } },
		{ new: true }
	).lean();
	if (!doc) throw await missingOrPublished(id);
	await audit(id, actor, 'UPDATE', { status: 'published' });
	return serialize(doc, true);
}

async function missingOrPublished(id: string): Promise<NewsletterError> {
	const there = await Newsletter.exists({ _id: id });
	return there ? new NewsletterError('PUBLISHED', 'This issue is already published.') : new NewsletterError('NOT_FOUND', 'Newsletter not found.');
}

/** Issues newest first. People who are not admins see published issues only. */
export async function listNewsletters(opts: { includeDrafts: boolean }) {
	await connectDB();
	const docs = await Newsletter.find(opts.includeDrafts ? {} : { status: 'published' })
		.select('-markdown')
		.sort({ week: -1 })
		.limit(104)
		.lean();
	return docs.map((d: any) => serialize(d));
}

export async function getNewsletter(id: string, opts: { includeDrafts: boolean }) {
	await connectDB();
	const doc: any = await Newsletter.findById(id).lean();
	if (!doc || (doc.status !== 'published' && !opts.includeDrafts)) return null;
	return serialize(doc, true);
}

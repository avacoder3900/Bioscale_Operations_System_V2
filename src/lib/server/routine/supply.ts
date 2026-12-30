/**
 * Supply — the third kind of routine work (hub PRD 12 §6.8).
 *
 * Source: standing targets (`kanban_standing_targets`) whose live actual is
 * under the reorder point. `scheduleId = 'standing:<targetId>'`; the item keeps
 * the board's `sourceRef` so the old supply loop sees it as the target's open
 * card and does not make a second one. Supply has no record collection: the
 * list item is the record.
 */
import { connectDB, StandingTarget, KanbanTask, PartDefinition, AuditLog, generateId } from '$lib/server/db';
import { computeActual } from '$lib/server/kanban/standing';
import type { DueOccurrence } from './logic.js';
import { PmInputError, cleanSupplyTarget, supplyDue } from './pm-logic.js';

type Actor = { _id: string; username: string };
const OPEN = ['holding', 'on_list', 'doing', 'waiting'];
/** After a supply item is done the target stays quiet this long (stock takes time to arrive). */
export const SUPPLY_QUIET_DAYS = 7;

export const supplyScheduleId = (targetId: string) => `standing:${targetId}`;

export async function supplyOccurrences(dateKey: string): Promise<DueOccurrence[]> {
	const targets = (await StandingTarget.find({ active: true }).lean()) as any[];
	if (!targets.length) return [];
	const ids = targets.map((t) => supplyScheduleId(String(t._id)));
	const quietSince = new Date(Date.now() - SUPPLY_QUIET_DAYS * 86_400_000);
	const [boardCards, recentlyDone] = await Promise.all([
		// Cards the old board loop spawned for the same target and that are still open.
		KanbanTask.find({ sourceRef: { $in: ids }, 'routine.scheduleId': { $exists: false }, status: { $nin: ['done', 'declined'] }, archived: { $ne: true } })
			.select('sourceRef')
			.lean() as Promise<any[]>,
		KanbanTask.find({ 'routine.scheduleId': { $in: ids }, listStatus: 'done', statusChangedAt: { $gte: quietSince } })
			.select('routine.scheduleId')
			.lean() as Promise<any[]>
	]);
	const blocked = new Set<string>([...boardCards.map((c) => String(c.sourceRef)), ...recentlyDone.map((c) => String(c.routine.scheduleId))]);

	const out: DueOccurrence[] = [];
	for (const t of targets) {
		const scheduleId = supplyScheduleId(String(t._id));
		if (blocked.has(scheduleId)) continue;
		const actual = await computeActual(t);
		if (!supplyDue(actual, t.reorderPoint)) continue;
		out.push({
			scheduleId,
			occurrenceDate: dateKey,
			title: `Restock ${t.name}`,
			description: [
				`${t.name} is at ${actual} (reorder point ${t.reorderPoint}, target ${t.target}).`,
				`Suggested batch: ${t.batchSize}.`,
				t.notes?.trim(),
				`Signal seen ${dateKey}`
			]
				.filter(Boolean)
				.join('\n'),
			fixedOwnerId: null,
			tags: ['supply'],
			sort: [0, String(t.name), '', scheduleId],
			rollOver: false,
			sourceRef: scheduleId
		});
	}
	return out;
}

export type SupplyTargetView = {
	id: string;
	name: string;
	metricKind: string;
	params: Record<string, any>;
	actual: number | null;
	target: number;
	reorderPoint: number;
	batchSize: number;
	below: boolean;
	active: boolean;
	notes: string | null;
	openItem: { id: string; trackingNumber: string | null; assignee: string | null; listStatus: string } | null;
};

export async function loadSupplyView(): Promise<{ targets: SupplyTargetView[] }> {
	await connectDB();
	const targets = (await StandingTarget.find({}).sort({ active: -1, name: 1 }).lean()) as any[];
	const open = (await KanbanTask.find({ 'routine.kind': 'supply', listStatus: { $in: OPEN }, archived: { $ne: true } })
		.select('trackingNumber assignee listStatus routine')
		.lean()) as any[];
	const openBy = new Map(open.map((o) => [String(o.routine.scheduleId), o]));
	const out: SupplyTargetView[] = [];
	for (const t of targets) {
		const actual = t.active === false ? null : await computeActual(t).catch(() => null);
		const o = openBy.get(supplyScheduleId(String(t._id)));
		out.push({
			id: String(t._id),
			name: t.name,
			metricKind: t.metric?.kind ?? 'manual',
			params: JSON.parse(JSON.stringify(t.metric?.params ?? {})),
			actual,
			target: t.target,
			reorderPoint: t.reorderPoint,
			batchSize: t.batchSize,
			below: supplyDue(actual, t.reorderPoint),
			active: t.active !== false,
			notes: t.notes ?? null,
			openItem: o ? { id: String(o._id), trackingNumber: o.trackingNumber ?? null, assignee: o.assignee?.username ?? null, listStatus: o.listStatus } : null
		});
	}
	return { targets: out };
}

async function audit(action: 'INSERT' | 'UPDATE', recordId: string, actor: Actor, reason: string, oldData?: unknown, newData?: unknown) {
	await AuditLog.create({ _id: generateId(), tableName: 'kanban_standing_targets', recordId, action, oldData: oldData ?? undefined, newData: newData ?? undefined, reason, changedBy: actor.username, changedAt: new Date() });
}

export async function saveSupplyTarget(id: string | null, input: Record<string, any>, actor: Actor): Promise<string> {
	await connectDB();
	const clean = cleanSupplyTarget(input);
	if (clean.metric.kind === 'part_stock' && !(await PartDefinition.exists({ _id: clean.metric.params.partId }))) throw new PmInputError('That part no longer exists.');
	if (!id) {
		const created = await StandingTarget.create({ _id: generateId(), ...clean, active: true, createdBy: actor.username });
		await audit('INSERT', String(created._id), actor, 'Supply target created', undefined, created.toObject());
		return String(created._id);
	}
	const old: any = await StandingTarget.findById(id).lean();
	if (!old) throw new PmInputError('That target no longer exists.');
	await StandingTarget.updateOne({ _id: id }, { $set: { ...clean, active: input.active === undefined ? old.active !== false : !!input.active } });
	await audit('UPDATE', id, actor, 'Supply target changed', old, clean);
	return id;
}

export async function setSupplyActive(id: string, active: boolean, actor: Actor) {
	await connectDB();
	const old: any = await StandingTarget.findById(id).select('active').lean();
	if (!old) throw new PmInputError('That target no longer exists.');
	await StandingTarget.updateOne({ _id: id }, { $set: { active } });
	await audit('UPDATE', id, actor, active ? 'Supply target switched on' : 'Supply target switched off', { active: old.active }, { active });
}

/** The count on hand of a manually counted target — anyone who can write to the list. */
export async function setSupplyCount(id: string, value: unknown, actor: Actor) {
	await connectDB();
	const n = Number(value);
	if (!Number.isFinite(n) || n < 0) throw new PmInputError('The count on hand must be a number.');
	const old: any = await StandingTarget.findById(id).select('metric').lean();
	if (!old || old.metric?.kind !== 'manual') throw new PmInputError('That target is not counted by hand.');
	await StandingTarget.updateOne({ _id: id }, { $set: { 'metric.params': { ...(old.metric.params ?? {}), value: n } } });
	await audit('UPDATE', id, actor, 'Count on hand updated', { value: old.metric.params?.value ?? null }, { value: n });
}

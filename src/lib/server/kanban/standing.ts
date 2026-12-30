/**
 * KB2-10 + KB2-13 — the supply loops. Live target-vs-actual from BIMS data;
 * below the reorder point → spawn exactly ONE card per target (idempotent),
 * plus a parts reorder sweep driven straight off PartDefinition.minimumOrderQty
 * (no per-part targets needed).
 *
 * Hub PRD 05 (2026-12-29): there is no board to commit to. A spawned supply
 * item is a list item in holding, tagged `supply`, created through the list
 * service; someone takes it from there. The idempotency rule is unchanged: one
 * open item per target or part, found by `sourceRef`.
 *
 * Chemistry inventory (decision 3): 'reagent_stock' computes from the shared
 * research-v2 ReagentInventory collection (item-level docs, status
 * active/depleted/expired/discarded) — the chemistry wiring available today.
 * A dedicated BIMS chemical-inventory system does not exist yet; when it
 * lands, extend the metric registry with one new kind in computeActual() +
 * the StandingTarget enum + the MCP schema. That is the whole contract.
 */
import {
	connectDB,
	StandingTarget,
	KanbanTask,
	KanbanTemplate,
	CartridgeRecord,
	PartDefinition,
	ReagentInventory
} from '$lib/server/db';
import { createListItem } from '$lib/server/list/service';

const SUPPLY_ACTOR = 'system:supply';

export async function computeActual(target: any): Promise<number | null> {
	const p = target.metric?.params ?? {};
	switch (target.metric?.kind) {
		case 'cartridge_phase_count': {
			const filter: any = {};
			if (Array.isArray(p.statuses) && p.statuses.length) filter.status = { $in: p.statuses };
			if (Array.isArray(p.skus) && p.skus.length) filter['sku.skuCode'] = { $in: p.skus };
			return CartridgeRecord.countDocuments(filter);
		}
		case 'part_stock': {
			if (!p.partId) return null;
			const part: any = await PartDefinition.findById(p.partId).select('inventoryCount').lean();
			return part?.inventoryCount ?? null;
		}
		case 'reagent_stock': {
			// research-v2 shared collection: one doc per physical reagent item.
			const filter: any = { status: { $in: Array.isArray(p.statuses) && p.statuses.length ? p.statuses : ['active'] } };
			if (p.catalogId) filter.catalogId = p.catalogId;
			if (p.variantKey) filter.variantKey = p.variantKey;
			if (p.type) filter.type = p.type;
			if (p.measure === 'volume') {
				const agg = await ReagentInventory.aggregate([
					{ $match: filter },
					{ $group: { _id: null, total: { $sum: { $ifNull: ['$volume', 0] } } } }
				]);
				return agg[0]?.total ?? 0;
			}
			return ReagentInventory.countDocuments(filter);
		}
		case 'manual':
			return typeof p.value === 'number' ? p.value : null;
		default:
			return null;
	}
}

/**
 * Hub PRD 05 §6.3: a supply item is a list item, created through the list
 * service — in holding (nobody's yet), tagged `supply`. There is no ready
 * queue to commit it to and no sizing; `autoCommit`, `spawnSizeClass` and a
 * template's size/class are no longer read. What "done" looks like is kept as
 * the final output (`dor.deliverable`), which is not list state.
 */
async function spawnSupplyItem(opts: {
	title: string;
	description: string;
	itemType?: string;
	source: string;
	sourceRef: string;
	tags?: string[];
	deliverable: string;
	handoffBrief?: string;
	actorUsername?: string;
}): Promise<string> {
	const item = await createListItem(
		{
			title: opts.title.slice(0, 200),
			description: opts.description,
			assigneeId: null,
			tags: [...new Set(['supply', ...(opts.tags ?? [])])],
			workMode: 'hands_on',
			source: opts.source,
			sourceRef: opts.sourceRef
		},
		{ _id: 'system', username: opts.actorUsername?.trim() || SUPPLY_ACTOR }
	);
	const $set: Record<string, unknown> = { 'dor.deliverable': opts.deliverable };
	if (opts.itemType && opts.itemType !== 'deliverable') $set.itemType = opts.itemType;
	if (opts.handoffBrief) $set['dor.handoffBrief'] = opts.handoffBrief;
	await KanbanTask.updateOne({ _id: item.id }, { $set });
	return item.id;
}

/** Spawn the build item for one below-reorder-point standing target. */
async function spawnStandingBuild(t: any, actual: number, actorUsername?: string): Promise<string> {
	const tpl: any = t.templateId ? await KanbanTemplate.findById(t.templateId).lean() : null;
	return spawnSupplyItem({
		title: `Build ${t.batchSize} × ${t.name}`,
		description: `Standing supply target "${t.name}" dropped to ${actual} (reorder point ${t.reorderPoint}, target ${t.target}). Suggested batch: ${t.batchSize}.`,
		itemType: tpl?.itemType ?? t.spawnItemType ?? 'deliverable',
		source: 'standing-target',
		sourceRef: `standing:${t._id}`,
		tags: tpl?.tags ?? [],
		deliverable: tpl?.dor?.deliverable ?? `${t.name} at or above ${t.target} (currently ${actual}); verify: recount`,
		handoffBrief: tpl?.dor?.handoffBrief,
		actorUsername
	});
}

/** Spawn the reorder item for one below-minimum part. */
async function spawnPartReorder(part: any): Promise<string> {
	return spawnSupplyItem({
		title: `Order ${part.minimumOrderQty} × ${part.partNumber} ${part.name ?? ''}`.trim(),
		description: `Part ${part.partNumber} (${part.name ?? 'unnamed'}) is at ${part.inventoryCount} on hand — at/below minimum order quantity ${part.minimumOrderQty}. Reorder batch: ${part.minimumOrderQty}${part.supplier ? ` from ${part.supplier}` : ''}.`,
		itemType: 'chore',
		source: 'part-reorder',
		sourceRef: `part-reorder:${part._id}`,
		deliverable: `Order placed for ${part.minimumOrderQty} × ${part.partNumber}; stock back above ${part.minimumOrderQty} (currently ${part.inventoryCount}); verify: PO recorded + receipt transaction logged`
	});
}

/**
 * Thermoseal restock (BUCKET-SYSTEM_PLAN v2 §3.4). Thermoseal is one
 * roll-counted part (THERMOSEAL_PART) consumed by length against an open roll;
 * the inventory count moves only when a roll is pulled. The floor is "always ≥ minRolls rolls on the shelf": when a pull
 * leaves fewer, one restock item is spawned in holding (idempotent on
 * sourceRef thermoseal-restock:<partId>) and its body carries the lead
 * time warning. Returns the open item id (existing or new).
 */
export async function ensureThermosealRestockCard(input: {
	partId: string;
	partNumber: string;
	name?: string | null;
	rollsOnHand: number;
	minRolls: number;
	leadTimeDays?: number | null;
	supplier?: string | null;
	minimumOrderQty?: number | null;
}): Promise<{ taskId: string; created: boolean }> {
	await connectDB();
	const sourceRef = `thermoseal-restock:${input.partId}`;
	const existing = await openSupplyCardId(sourceRef);
	if (existing) return { taskId: existing, created: false };

	const orderQty = Math.max(input.minimumOrderQty ?? 0, input.minRolls - input.rollsOnHand, 1);
	const lead = input.leadTimeDays && input.leadTimeDays > 0
		? `Supplier lead time is ${input.leadTimeDays} day${input.leadTimeDays === 1 ? '' : 's'} — order today so the shelf is never empty.`
		: 'Lead time applies — no lead time is recorded on the part; order today so the shelf is never empty.';
	const taskId = await spawnSupplyItem({
		title: `Restock thermoseal ${input.partNumber} — ${input.rollsOnHand} roll${input.rollsOnHand === 1 ? '' : 's'} on hand (min ${input.minRolls})`,
		description: `Thermoseal ${input.partNumber}${input.name ? ` (${input.name})` : ''} is at ${input.rollsOnHand} roll${input.rollsOnHand === 1 ? '' : 's'} in inventory — below the ${input.minRolls}-roll floor (BUCKET-SYSTEM_PLAN v2 §3.4). ${lead} Order at least ${orderQty} roll${orderQty === 1 ? '' : 's'}${input.supplier ? ` from ${input.supplier}` : ''}.`,
		itemType: 'chore',
		source: 'thermoseal-restock',
		sourceRef,
		tags: ['thermoseal', 'restock'],
		deliverable: `PO placed for ≥ ${orderQty} × ${input.partNumber}; rolls received and ${input.partNumber} inventory back to ≥ ${input.minRolls} (currently ${input.rollsOnHand}); verify: receipt transaction logged`
	});
	return { taskId, created: true };
}

async function openSupplyCardId(sourceRef: string): Promise<string | null> {
	const open: any = await KanbanTask.findOne({ sourceRef, status: { $ne: 'done' }, archived: false })
		.select('_id status')
		.lean();
	return open?._id ?? null;
}

export interface StandingStatusRow {
	targetId: string;
	name: string;
	actual: number | null;
	target: number;
	reorderPoint: number;
	batchSize: number;
	belowReorderPoint: boolean;
	autoCommit: boolean;
	openOptionId: string | null;
}

export interface PartsReorderRow {
	partId: string;
	partNumber: string;
	name: string | null;
	inventoryCount: number;
	minimumOrderQty: number;
	openTaskId: string | null;
}

export interface SupplyStatus {
	targets: StandingStatusRow[];
	partsReorder: PartsReorderRow[];
}

/**
 * KB2-13 — parts reorder sweep. No per-part standing targets: the sweep reads
 * minimumOrderQty + inventoryCount straight off PartDefinition and spawns one
 * auto-committed "Order {part}" chore card per below-minimum part (idempotent
 * on sourceRef part-reorder:<partId>).
 */
export async function partsReorderSweep(opts?: { spawn?: boolean }): Promise<PartsReorderRow[]> {
	await connectDB();
	const parts = (await PartDefinition.find({
		isActive: { $ne: false },
		minimumOrderQty: { $gt: 0 },
		$expr: { $lte: ['$inventoryCount', '$minimumOrderQty'] }
	})
		.select('partNumber name inventoryCount minimumOrderQty supplier')
		.sort({ partNumber: 1 })
		.lean()) as any[];

	const rows: PartsReorderRow[] = [];
	for (const part of parts) {
		let openTaskId = await openSupplyCardId(`part-reorder:${part._id}`);
		if (!openTaskId && opts?.spawn) openTaskId = await spawnPartReorder(part);
		rows.push({
			partId: part._id,
			partNumber: part.partNumber,
			name: part.name ?? null,
			inventoryCount: part.inventoryCount ?? 0,
			minimumOrderQty: part.minimumOrderQty,
			openTaskId
		});
	}
	return rows;
}

/**
 * The supply loop tick: standing targets + the parts reorder sweep. Runs on
 * Queue-page load and the daily cron (both with spawn:true), and read-only
 * from the MCP/agent status path unless spawn is requested.
 */
export async function standingStatus(opts?: { spawn?: boolean; actorUsername?: string }): Promise<SupplyStatus> {
	await connectDB();
	const targets = (await StandingTarget.find({ active: true }).lean()) as any[];
	const rows: StandingStatusRow[] = [];

	for (const t of targets) {
		const actual = await computeActual(t);
		const below = actual !== null && actual < t.reorderPoint;

		let openOptionId = await openSupplyCardId(`standing:${t._id}`);
		if (below && !openOptionId && opts?.spawn) {
			openOptionId = await spawnStandingBuild(t, actual!, opts.actorUsername);
		}

		rows.push({
			targetId: t._id,
			name: t.name,
			actual,
			target: t.target,
			reorderPoint: t.reorderPoint,
			batchSize: t.batchSize,
			belowReorderPoint: below,
			autoCommit: t.autoCommit !== false,
			openOptionId
		});
	}

	const partsReorder = await partsReorderSweep({ spawn: opts?.spawn });
	if (opts?.spawn) {
		// Thermoseal floor (BUCKET-SYSTEM_PLAN v2 §3.4) rides the same tick so a
		// shelf below 2 rolls gets its card even if nobody opens the bucket board.
		// Lazy import: thermoseal-service imports this module.
		await import('$lib/server/services/thermoseal-service')
			.then(({ checkFloor }) => checkFloor({}))
			.catch((e) => console.error('[kanban/standing] thermoseal floor check failed:', e));
	}
	return { targets: rows, partsReorder };
}

// Coalescing state for requestSupplyCheckForPart, per part, per process.
const supplyCheck = new Map<string, { last: number; timer: ReturnType<typeof setTimeout> | null }>();
const SUPPLY_COALESCE_MS = 1_500;      // a burst of scans folds into one trailing check
const SUPPLY_IMMEDIATE_AFTER_MS = 30_000; // ...but an isolated decrement still checks at once

/**
 * Coalescing front door for checkSupplyForPart (added 2026-09-25).
 *
 * The raw check is 4+ queries and the inventory path fired it once per debit —
 * two per bucket scan-in, unawaited. At a rapid scanning pace those piled up
 * against a 10-socket pool and starved the scans themselves. This fires
 * immediately when the part has been quiet, and otherwise schedules ONE trailing
 * check shortly after the last decrement, which sees the final count. Nothing is
 * dropped: a burst still gets a check, just one instead of forty.
 *
 * Synchronous and never throws, so it is safe to call fire-and-forget.
 */
export function requestSupplyCheckForPart(partDefinitionId: string): void {
	const now = Date.now();
	let s = supplyCheck.get(partDefinitionId);
	if (!s) {
		s = { last: 0, timer: null };
		supplyCheck.set(partDefinitionId, s);
	}
	const state = s;
	if (!state.timer && now - state.last >= SUPPLY_IMMEDIATE_AFTER_MS) {
		state.last = now;
		void checkSupplyForPart(partDefinitionId);
		return;
	}
	if (state.timer) clearTimeout(state.timer);
	state.timer = setTimeout(() => {
		state.timer = null;
		state.last = Date.now();
		void checkSupplyForPart(partDefinitionId);
	}, SUPPLY_COALESCE_MS);
}

/**
 * KB2-13 event-driven trigger: called (fire-and-forget) by the inventory
 * transaction service after a stock decrement. Checks the part-reorder rule
 * for THAT part plus any active part_stock standing targets pointing at it.
 * Must never throw into the caller.
 *
 * Callers on a hot path should go through requestSupplyCheckForPart instead.
 */
export async function checkSupplyForPart(partDefinitionId: string): Promise<void> {
	try {
		await connectDB();
		const part: any = await PartDefinition.findById(partDefinitionId)
			.select('partNumber name inventoryCount minimumOrderQty supplier isActive')
			.lean();
		if (!part) return;

		if (
			part.isActive !== false &&
			(part.minimumOrderQty ?? 0) > 0 &&
			(part.inventoryCount ?? 0) <= part.minimumOrderQty &&
			!(await openSupplyCardId(`part-reorder:${part._id}`))
		) {
			await spawnPartReorder(part);
		}

		const targets = (await StandingTarget.find({
			active: true,
			'metric.kind': 'part_stock',
			'metric.params.partId': partDefinitionId
		}).lean()) as any[];
		for (const t of targets) {
			const actual = await computeActual(t);
			if (actual !== null && actual < t.reorderPoint && !(await openSupplyCardId(`standing:${t._id}`))) {
				await spawnStandingBuild(t, actual);
			}
		}
	} catch (e) {
		console.error('[kanban/standing] checkSupplyForPart failed:', e);
	}
}

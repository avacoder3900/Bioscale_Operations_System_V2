import { AuditLog, InventoryTransaction, PartDefinition } from '$lib/server/db/models';
import { generateId } from '$lib/server/db/utils.js';
import { recordTransaction } from '$lib/server/services/inventory-transaction';
import { getDeviceAssemblyWI, tabLabel } from '$lib/server/services/device-assembly-wi';

// Heat shield strips are cut on the Cricut in batches, ahead of SPU builds.
// The strip is a subassembly part: its components (the aluminum foil tape, 8 in
// per strip) come off stock when a batch is cut, and each SPU build takes one strip.

export const STRIP_PART_NUMBER = 'SBA-SPU-005';
export const STRIPS_PER_CUT = 7;

export class StripError extends Error {}

type Actor = { _id: string; username: string };

export async function loadStripPart(): Promise<{ strip: any; components: { part: any; perStrip: number }[] } | null> {
	const strip = await PartDefinition.findOne({ partNumber: STRIP_PART_NUMBER }).lean() as any;
	if (!strip) return null;
	const list: any[] = strip.components ?? [];
	const parts = await PartDefinition.find({ _id: { $in: list.map((c) => c.partDefinitionId) } })
		.select('partNumber name inventoryCount unitOfMeasure')
		.lean() as any[];
	const byId = new Map(parts.map((p) => [String(p._id), p]));
	return {
		strip,
		components: list
			.map((c) => ({ part: byId.get(String(c.partDefinitionId)), perStrip: Number(c.quantity) || 1 }))
			.filter((c) => c.part)
	};
}

/** The WI procedure section for cutting heat shields (Cricut: Heat Shield). */
export async function loadCricutProcedure(): Promise<{ label: string; steps: any[] } | null> {
	const wi = await getDeviceAssemblyWI();
	const section = (wi?.sections ?? []).find((s: any) => s.type === 'procedure' && /heat shield/i.test(`${s.title ?? ''} ${s.tabLabel ?? ''}`));
	if (!section) return null;
	return { label: tabLabel(section), steps: section.steps ?? [] };
}

type Component = { part: any; perStrip: number };

/** What one cut uses, or why it can't run. Shared by the real cut and the preview. */
export function planCut(components: Component[]): { used: { part: any; need: number }[]; short: string | null; message: string } {
	const used = components.map((c) => ({ part: c.part, need: c.perStrip * STRIPS_PER_CUT }));
	const lack = used.find((u) => Number(u.part.inventoryCount ?? 0) < u.need);
	const short = lack
		? `Not enough ${lack.part.partNumber}: need ${lack.need} ${lack.part.unitOfMeasure ?? 'ea'}, have ${Number(lack.part.inventoryCount ?? 0)}. Nothing deducted.`
		: null;
	const list = used.map((u) => `${u.need} ${u.part.unitOfMeasure ?? 'ea'} ${u.part.partNumber}`).join(', ');
	return { used, short, message: `Cut ${STRIPS_PER_CUT} strips. Used ${list}.` };
}

/** One Cricut batch: deduct the components for STRIPS_PER_CUT strips and add the strips to stock. */
export async function cutStrips(actor: Actor): Promise<string> {
	const loaded = await loadStripPart();
	if (!loaded) throw new StripError(`${STRIP_PART_NUMBER} is not in BIMS.`);
	const { strip, components } = loaded;
	if (!components.length) throw new StripError(`${STRIP_PART_NUMBER} has no component parts.`);

	const plan = planCut(components);
	if (plan.short) throw new StripError(plan.short);

	const batchId = generateId();
	const note = `Cricut batch ${batchId}: ${STRIPS_PER_CUT} × ${STRIP_PART_NUMBER}`;
	const used: string[] = [];
	for (const { part, need } of plan.used) {
		await recordTransaction({
			transactionType: 'consumption',
			partDefinitionId: String(part._id),
			quantity: need,
			operatorId: actor._id,
			operatorUsername: actor.username,
			notes: note
		});
		used.push(`${need} ${part.unitOfMeasure ?? 'ea'} ${part.partNumber}`);
	}
	await recordTransaction({
		transactionType: 'creation',
		partDefinitionId: String(strip._id),
		quantity: STRIPS_PER_CUT,
		operatorId: actor._id,
		operatorUsername: actor.username,
		notes: note
	});

	await AuditLog.create({
		_id: generateId(),
		tableName: 'part_definitions',
		recordId: String(strip._id),
		action: 'UPDATE',
		oldData: { inventoryCount: strip.inventoryCount ?? 0 },
		newData: { inventoryCount: (strip.inventoryCount ?? 0) + STRIPS_PER_CUT, batchId, used },
		changedAt: new Date(),
		changedBy: actor.username,
		changedFields: ['inventoryCount'],
		reason: `Cut ${STRIPS_PER_CUT} heat shield strips (${used.join(', ')})`
	});

	return plan.message;
}

export async function recentCuts(stripId: string, limit = 10) {
	return InventoryTransaction.find({ partDefinitionId: stripId, transactionType: 'creation' })
		.sort({ performedAt: -1 })
		.limit(limit)
		.select('quantity previousQuantity newQuantity operatorUsername performedBy performedAt')
		.lean();
}

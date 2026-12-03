import { connectDB } from '$lib/server/db/connection';
import { GeneratedBarcode, Spu, AuditLog, generateId } from '$lib/server/db';
import { nanoid } from 'nanoid';

const PREFIX_KEY = 'SPU_BT_M01';
const TYPE = 'spu';
const PAD = 4;
const FAMILY_PREFIX = 'BT-M01';
const UDI_RE = /^BT-M01-(\d{4})-(\d{4})$/;
const MAX_PROBE = 1000;

function formatUdi(group3: string, seq: number): string {
	return `${FAMILY_PREFIX}-${group3}-${String(seq).padStart(PAD, '0')}`;
}

async function highestExistingUdi(): Promise<{ group3: string; seq: number } | null> {
	const candidates: any[] = await Spu.find(
		{ udi: { $regex: '^BT-M01-\\d{4}-\\d{4}$' } },
		{ udi: 1 }
	)
		.lean()
		.limit(0);
	let best: { group3: string; seq: number } | null = null;
	for (const c of candidates) {
		const m = (c.udi as string).match(UDI_RE);
		if (!m) continue;
		const seq = parseInt(m[2], 10);
		if (!Number.isFinite(seq)) continue;
		if (!best || seq > best.seq) best = { group3: m[1], seq };
	}
	return best;
}

async function repairNullBarcodeRows(): Promise<void> {
	const broken: any[] = await GeneratedBarcode.find({
		$or: [{ barcode: null }, { barcode: { $exists: false } }]
	})
		.lean()
		.limit(50);
	for (const row of broken) {
		await GeneratedBarcode.updateOne(
			{ _id: row._id },
			{ $set: { barcode: `__counter__${row.prefix ?? 'unknown'}_${nanoid(10)}` } }
		);
	}
}

export async function generateNextSpuUdi(actor?: { _id: string; username: string }): Promise<string> {
	await connectDB();

	await repairNullBarcodeRows();

	const highest = await highestExistingUdi();
	const group3 = highest?.group3 ?? '0000';
	const startFloor = highest?.seq ?? 0;

	// The next UDI is always the one after the highest SPU that exists. The
	// counter is only a lock against two stations allocating at once, so it is
	// re-synced to that floor in BOTH directions: numbers that were handed out
	// but never became an SPU (deleted drafts, aborted builds) are reused rather
	// than leaving gaps in the series.
	await GeneratedBarcode.updateOne(
		{ prefix: PREFIX_KEY, sequence: { $ne: startFloor } },
		{ $set: { sequence: startFloor } },
		{ upsert: false }
	);

	const placeholderBarcode = `__counter__${PREFIX_KEY}_${nanoid(10)}`;
	const counter = (await GeneratedBarcode.findOneAndUpdate(
		{ prefix: PREFIX_KEY },
		{
			$inc: { sequence: 1 },
			$setOnInsert: { barcode: placeholderBarcode, type: TYPE }
		},
		{ upsert: true, new: true, setDefaultsOnInsert: true }
	)) as any;

	let seq: number = counter.sequence ?? 1;
	if (seq <= startFloor) {
		const bumped = (await GeneratedBarcode.findByIdAndUpdate(
			counter._id,
			{ $set: { sequence: startFloor + 1 } },
			{ new: true }
		)) as any;
		seq = bumped.sequence;
	}

	let udi = formatUdi(group3, seq);
	let probes = 0;
	while (probes < MAX_PROBE) {
		const collision = await Spu.exists({ udi });
		if (!collision) break;
		probes++;
		const next = (await GeneratedBarcode.findOneAndUpdate(
			{ prefix: PREFIX_KEY },
			{ $inc: { sequence: 1 } },
			{ new: true }
		)) as any;
		seq = next.sequence;
		udi = formatUdi(group3, seq);
	}
	if (probes >= MAX_PROBE) throw new Error('Unable to allocate unique SPU UDI after probing');

	await GeneratedBarcode.findByIdAndUpdate(counter._id, {
		$set: { barcode: udi, type: TYPE }
	});

	await AuditLog.create({
		_id: generateId(),
		tableName: 'generated_barcodes',
		recordId: counter._id,
		action: 'INSERT',
		changedBy: actor?.username ?? actor?._id ?? 'system',
		changedAt: new Date(),
		newData: { allocated: udi, kind: 'spu_udi', group3, seq, probes }
	});

	return udi;
}

/** The UDI the next allocation will most likely return, without consuming it (for "Next UDI" previews). */
export async function peekNextSpuUdi(): Promise<string> {
	await connectDB();
	const highest = await highestExistingUdi();
	return formatUdi(highest?.group3 ?? '0000', (highest?.seq ?? 0) + 1);
}

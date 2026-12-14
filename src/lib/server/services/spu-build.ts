import { SpuBuild, SpuBucket, Spu, ReceivingLot, PartDefinition, AuditLog, InventoryTransaction, DeviceAssemblyMaterialPull, CartridgeRecord } from '$lib/server/db/models/index.js';
import { generateNextSpuUdi, peekNextSpuUdi } from './udi-generator';
import { generateId } from '$lib/server/db/utils.js';
import { getDeviceAssemblyWI, findSection, findStep, type Actor } from './device-assembly-wi';
import { pullMaterialsForStep } from './device-assembly-wi-pulls';
import { resolveBucketId } from './bucket-service';
import { resolveBadge, badgeHolderCan, isBadgeCode, type BadgeHolder } from './badge-service';
import {
	answerFor,
	currentStep,
	bucketLabel,
	buildLabel,
	buildProgress,
	checksLeft,
	finalSubassembly,
	sectionChecked,
	sectionsToCheck,
	deducts,
	doneStepIds,
	findStepForPart,
	neededProcedureIds,
	normalizeBucketCode,
	partsOf,
	scanKey,
	scannedKeys,
	sectionConfirmed,
	serialFor,
	serialsLeft,
	serialReady,
	materialForField,
	requiredSections,
	sectionsUsingPart,
	SLOT_HOLDING_STATUSES,
	stepNeed,
	tabLabel,
	type WiMaterial,
	type WiStep
} from '$lib/spu-build/progress';

// Building several SPUs at once (/spu/assembly-wi/build). Each SPU lives in
// its own bucket; scanning a bucket picks the build, and scanning the lot label
// on a parts bag deducts that part against the step of the picked build that
// still needs it. Deductions go through pullMaterialsForStep(), the same path
// as the WI page's manual pull form, so inventory counts, low-stock alerts and
// per-step pull history all stay in one place.

/** A failure whose message is written for the operator and safe to show. */
export class BuildError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'BuildError';
	}
}

/** Who is building: the name they gave (or their badge's), and the account it is attributed to. */
export type BuildOperator = { name: string; user: Actor; badgeCode?: string | null };

export type BuildOutcome = { kind: 'ok' | 'warn'; message: string; buildId?: string };

const BOARD_COMPLETED_WINDOW_MS = 24 * 60 * 60 * 1000;

function operatorDoc(op: BuildOperator) {
	return { name: op.name, userId: op.user._id, username: op.user.username, badgeCode: op.badgeCode ?? null };
}

function warn(message: string): BuildOutcome {
	return { kind: 'warn', message };
}

function lotName(lot: any): string {
	return lot.lotNumber || lot.bagBarcode || lot.lotId || String(lot._id);
}

function partLabel(m: WiMaterial): string {
	return m.partNumber || m.name;
}

async function requireWi(): Promise<any> {
	const wi = await getDeviceAssemblyWI();
	if (!wi) throw new BuildError('Import the SPU Assembly Work Instruction before building.');
	return wi;
}

async function loadOpenBuild(buildId: string): Promise<any> {
	const build = await SpuBuild.findById(buildId).lean() as any;
	if (!build) throw new BuildError('That build no longer exists. Reload the page.');
	if (build.status === 'cancelled') throw new BuildError(`${buildLabel(build)} was cancelled. Nothing recorded.`);
	if (build.status !== 'in_progress') throw new BuildError(`${buildLabel(build)} is already complete. Nothing recorded.`);
	return build;
}

function sectionOrThrow(wi: any, sectionNumber: number): any {
	const section = findSection(wi, sectionNumber);
	if (!section) throw new BuildError('That section is no longer on the work instruction. Reload the page.');
	return section;
}

async function audit(action: string, build: { _id: string; buildNumber: number; bucketCode: string; bucketNumber?: number | null }, op: BuildOperator, data: Record<string, unknown>) {
	await AuditLog.create({
		_id: generateId(),
		tableName: 'spu_builds',
		recordId: String(build._id),
		action,
		newData: { operation: data.operation, buildNumber: build.buildNumber, bucket: bucketLabel(build), bucketCode: build.bucketCode, operatorName: op.name, ...data },
		changedAt: new Date(),
		changedBy: op.user.username
	});
}

// ── board ──────────────────────────────────────────────────────────────────

async function nextBucketNumber(): Promise<number> {
	const last = await SpuBucket.findOne({}).sort({ number: -1 }).select('number').lean() as any;
	return (last?.number ?? 0) + 1;
}

/** Builds on the board: every one in progress, plus those finished or cancelled in the last 24 h. And the bucket list. */
export async function loadBoard(): Promise<{ builds: any[]; nextBuildNumber: number; nextUdi: string; buckets: any[]; nextBucketNumber: number }> {
	const since = new Date(Date.now() - BOARD_COMPLETED_WINDOW_MS);
	const [builds, last, buckets, nextBucket, nextUdi] = await Promise.all([
		SpuBuild.find({
			$or: [
				{ status: 'in_progress' },
				{ status: 'completed', completedAt: { $gte: since } },
				{ status: 'cancelled', cancelledAt: { $gte: since } }
			]
		})
			.sort({ buildNumber: 1 })
			.lean(),
		SpuBuild.findOne({}).sort({ buildNumber: -1 }).select('buildNumber').lean() as any,
		SpuBucket.find({ active: true }).sort({ number: 1 }).select('number qrCode addedAt').lean(),
		nextBucketNumber(),
		peekNextSpuUdi().catch(() => '')
	]);
	return {
		builds: JSON.parse(JSON.stringify(builds)),
		nextBuildNumber: (last?.buildNumber ?? 0) + 1,
		nextUdi,
		buckets: JSON.parse(JSON.stringify(buckets)),
		nextBucketNumber: nextBucket
	};
}

// ── buckets ────────────────────────────────────────────────────────────────

async function findBucket(code: string | null): Promise<any | null> {
	return code ? SpuBucket.findOne({ qrCode: code, active: true }).lean() : null;
}

/**
 * Register a bucket's QR code as the next bucket number ("Bucket 3"). A QR code
 * that is already a bucket just says which one; a code that is some other kind
 * of label (lot, part, cartridge, badge, cartridge-line tub) is refused.
 */
export async function registerBucket(input: { qrCode: string }, op: BuildOperator): Promise<BuildOutcome & { bucketId?: string; bucketNumber?: number }> {
	const raw = input.qrCode.trim();
	const qrCode = normalizeBucketCode(raw);
	if (!qrCode) throw new BuildError(`${raw || 'That'} doesn't look like a bucket QR code.`);
	const existing = await SpuBucket.findOne({ qrCode }).lean() as any;
	if (existing) return { kind: 'warn', message: `That QR code is already Bucket ${existing.number}.`, bucketId: String(existing._id), bucketNumber: existing.number };
	const what = await whatElseIsIt(raw);
	if (what) throw new BuildError(`${raw} is ${what}, not a bucket QR code. Nothing added.`);

	// number is unique: if two stations add a bucket at the same moment, the loser takes the next number.
	for (let attempt = 0; attempt < 4; attempt += 1) {
		const number = await nextBucketNumber();
		try {
			const doc = await SpuBucket.create({
				_id: generateId(),
				number,
				qrCode,
				active: true,
				addedBy: { name: op.name, userId: op.user._id, username: op.user.username },
				addedAt: new Date()
			});
			await AuditLog.create({
				_id: generateId(),
				tableName: 'spu_buckets',
				recordId: String(doc._id),
				action: 'INSERT',
				newData: { operation: 'spu_bucket_register', number, qrCode, operatorName: op.name },
				changedAt: new Date(),
				changedBy: op.user.username
			});
			return { kind: 'ok', message: `QR code added as Bucket ${number}.`, bucketId: String(doc._id), bucketNumber: number };
		} catch (e: any) {
			if (e?.code !== 11000) throw e;
			const same = await SpuBucket.findOne({ qrCode }).lean() as any;
			if (same) return { kind: 'warn', message: `That QR code was just added as Bucket ${same.number}.`, bucketId: String(same._id), bucketNumber: same.number };
		}
	}
	throw new BuildError('Could not assign a bucket number. Try again.');
}

// ── start ──────────────────────────────────────────────────────────────────

/** Start the next SPU in a registered bucket (by SpuBucket id, or by its scanned QR code). */
export async function startBuild(input: { bucketId?: string | null; bucketCode?: string | null }, op: BuildOperator): Promise<BuildOutcome> {
	const bucket = input.bucketId
		? await SpuBucket.findOne({ _id: input.bucketId, active: true }).lean() as any
		: await findBucket(normalizeBucketCode(input.bucketCode ?? '')) as any;
	if (!bucket) {
		throw new BuildError(input.bucketCode?.trim()
			? `${input.bucketCode.trim()} isn't a registered bucket. Scan it to add it as a new bucket.`
			: 'That bucket is no longer registered. Reload the page.');
	}
	const bucketCode = bucket.qrCode;
	const label = `Bucket ${bucket.number}`;
	const wi = await requireWi();

	const holder = await SpuBuild.findOne({ bucketCode, status: 'in_progress' }).select('buildNumber udi').lean() as any;
	if (holder) throw new BuildError(`${label} already holds ${buildLabel(holder)}. Finish that build or use another bucket.`);

	// The SPU itself: the next UDI in the series and its inventory record, so the
	// unit shows up on the SPU Inventory page the moment the build starts.
	const { udi, spuId } = await createSpuForBuild(op, wi, new Date());

	// buildNumber is unique: if two stations start at the same moment, the loser retries with the next number.
	for (let attempt = 0; attempt < 4; attempt += 1) {
		const last = await SpuBuild.findOne({}).sort({ buildNumber: -1 }).select('buildNumber').lean() as any;
		const buildNumber = (last?.buildNumber ?? 0) + 1;
		const now = new Date();
		try {
			const doc = await SpuBuild.create({
				_id: generateId(),
				buildNumber,
				bucketCode,
				bucketId: String(bucket._id),
				bucketNumber: bucket.number,
				status: 'in_progress',
				wiId: String(wi._id),
				wiDocumentNumber: wi.documentNumber,
				wiVersionAtStart: wi.currentVersion,
				startedBy: operatorDoc(op),
				startedAt: now,
				lastActivityAt: now,
				lastActivityBy: op.name,
				completedSteps: [],
				scans: [],
				spuId,
				udi
			});
			await Spu.updateOne({ _id: spuId }, { $set: { 'assembly.sessionId': String(doc._id) } });
			await audit('INSERT', { _id: doc._id, buildNumber, bucketCode, bucketNumber: bucket.number }, op, { operation: 'spu_build_start', wiVersion: wi.currentVersion, udi, spuId });
			return { kind: 'ok', message: `${udi} started in ${label} by ${op.name}.`, buildId: String(doc._id) };
		} catch (e: any) {
			if (e?.code !== 11000) { await abandonSpu(spuId, op, 'build_start_failed'); throw e; }
			const clash = await SpuBuild.findOne({ bucketCode, status: 'in_progress' }).select('buildNumber udi').lean() as any;
			if (clash) { await abandonSpu(spuId, op, 'bucket_taken_at_other_station'); throw new BuildError(`${label} was just started as ${buildLabel(clash)} at another station.`); }
		}
	}
	await abandonSpu(spuId, op, 'build_start_failed');
	throw new BuildError('Could not assign an SPU number. Try again.');
}

/** Allocate the next UDI and create the SPU inventory record for a build. */
async function createSpuForBuild(op: BuildOperator, wi: any, startedAt: Date): Promise<{ udi: string; spuId: string }> {
	const udi = await generateNextSpuUdi(op.user);
	const spuId = generateId();
	await Spu.create({
		_id: spuId,
		udi,
		status: 'assembling',
		assemblyStatus: 'in_progress',
		statusTransitions: [{
			_id: generateId(),
			from: null,
			to: 'assembling',
			changedBy: { _id: op.user._id, username: op.user.username },
			changedAt: startedAt,
			reason: 'auto_created_build_spu'
		}],
		assembly: {
			workInstructionId: String(wi._id),
			workInstructionVersion: wi.currentVersion,
			workInstructionTitle: wi.title,
			startedAt,
			operator: { _id: op.user._id, username: op.user.username }
		},
		createdBy: op.user._id
	});
	return { udi, spuId };
}

/** Give a build that started before UDIs were allocated its SPU: the next UDI in the series plus the inventory record. */
export async function assignUdi(input: { buildId: string }, op: BuildOperator): Promise<BuildOutcome> {
	const build = await SpuBuild.findById(input.buildId).lean() as any;
	if (!build) throw new BuildError('That build no longer exists. Reload the page.');
	if (build.udi) return warn(`${bucketLabel(build)} is already ${build.udi}.`);
	if (build.status === 'cancelled') throw new BuildError(`SPU ${build.buildNumber} was cancelled, so it gets no UDI.`);
	const wi = await requireWi();
	const { udi, spuId } = await createSpuForBuild(op, wi, build.startedAt ?? new Date());
	const r = await SpuBuild.updateOne({ _id: build._id, udi: null }, { $set: { udi, spuId, lastActivityAt: new Date(), lastActivityBy: op.name } });
	if (!r.modifiedCount) { await abandonSpu(spuId, op, 'udi_assigned_elsewhere'); return warn(`SPU ${build.buildNumber} was just given a UDI at another station. Reload the page.`); }
	await Spu.updateOne({ _id: spuId }, { $set: { 'assembly.sessionId': String(build._id) } });
	await syncSerialsToSpu(build, spuId);
	if (build.status === 'completed') await setSpuStatus({ spuId }, op, 'validating', 'completed', 'build_completed', { 'assembly.completedAt': build.completedAt ?? new Date() });
	await audit('UPDATE', build, op, { operation: 'spu_build_assign_udi', udi, spuId, wasBuildNumber: build.buildNumber });
	return { kind: 'ok', message: `SPU ${build.buildNumber} is now ${udi}. It is in SPU Inventory.`, buildId: String(build._id) };
}

// ── DHR serial numbers ──────────────────────────────────────────────────────
//
// Steps whose WI text says "Enter <X> Serial Number in DHR" carry dhrFields.
// The operator types each serial on the build card; it is stored on the build
// and mirrored into Spu.parts (marker barcodeData "dhr:<stepId>:<field>") so
// the SPU's Full Document → Parts Traceability shows it.

const SERIAL_MAX = 64;

function cleanSerial(raw: string | null | undefined): string {
	const v = (raw ?? '').trim().replace(/\s+/g, ' ');
	if (!v) throw new BuildError('Type the serial number first.');
	if (v.length > SERIAL_MAX) throw new BuildError(`Serial numbers are at most ${SERIAL_MAX} characters.`);
	return v;
}

function dhrMarker(stepId: string, field: string): string {
	return `dhr:${stepId}:${field}`;
}

/** Mirror every recorded serial onto the SPU record's parts list (replace the dhr-marked rows). */
async function syncSerialsToSpu(build: any, spuId: string | null | undefined) {
	if (!build || !spuId) return;
	const serials: any[] = build.serials ?? [];
	const scans: any[] = (build.scans ?? []).filter((x: any) => x.status === 'recorded');
	try {
		const spu = await Spu.findById(spuId).select('parts finalizedAt').lean() as any;
		if (!spu || spu.finalizedAt) return;
		const parts: any[] = (spu.parts ?? []).filter((pt: any) => !String(pt.barcodeData ?? '').startsWith('dhr:'));
		for (const r of serials) {
			const lot = scans.find((x: any) => x.stepId === r.stepId && (r.partDefinitionId ? x.partDefinitionId === r.partDefinitionId : r.partNumber && x.partNumber === r.partNumber));
			parts.push({
				_id: generateId(),
				partDefinitionId: r.partDefinitionId ?? undefined,
				partNumber: r.partNumber ?? undefined,
				partName: r.field,
				lotNumber: lot?.lotLabel ?? undefined,
				serialNumber: r.serial,
				scannedAt: r.recordedAt,
				scannedBy: { _id: r.operator?.userId, username: r.operator?.username },
				barcodeData: dhrMarker(r.stepId, r.field)
			});
		}
		await Spu.updateOne({ _id: spuId }, { $set: { parts } });
	} catch (e) {
		console.error('[spu-build] syncSerialsToSpu', e);
	}
}

export async function recordSerial(input: { buildId: string; sectionNumber: number; stepId: string; field: string; serial: string }, op: BuildOperator): Promise<BuildOutcome> {
	const serial = cleanSerial(input.serial);
	const build = await loadOpenBuild(input.buildId);
	const wi = await requireWi();
	const section = sectionOrThrow(wi, input.sectionNumber);
	const step = findStep(section, { stepId: input.stepId }) as WiStep | null;
	if (!step) throw new BuildError('That step is no longer in this section. Reload the page.');
	const field = (step.dhrFields ?? []).find((f) => f === input.field);
	if (!field) throw new BuildError(`Step ${step.stepNumber} has no "${input.field}" serial number to record. Reload the page.`);
	if (serialFor(build, step._id, field)) return warn(`The ${field} serial number on step ${step.stepNumber} is already recorded. Use Change to replace it.`);
	const current = currentStep(section, build, wi);
	if (current && current._id !== step._id) throw new BuildError(`Finish step ${current.stepNumber} first: ${whatStepNeeds(current, build, wi)}.`);
	if (!serialReady(step, build, field)) {
		const part = materialForField(step, field);
		throw new BuildError(part ? `Scan ${partLabel(part)} first, then enter its serial number.` : `Scan step ${step.stepNumber}'s parts first, then enter the serial number.`);
	}

	const m = materialForField(step, field);
	const now = new Date();
	const r = await SpuBuild.updateOne(
		{ _id: build._id, status: 'in_progress', serials: { $not: { $elemMatch: { stepId: step._id, field } } } },
		{
			$push: { serials: { stepId: step._id, sectionNumber: section.number, stepNumber: step.stepNumber, field, serial, partNumber: m?.partNumber ?? null, partDefinitionId: m?.partDefinitionId ?? null, operator: operatorDoc(op), recordedAt: now } },
			$set: { lastActivityAt: now, lastActivityBy: op.name }
		}
	);
	if (!r.modifiedCount) return warn(`The ${field} serial number on step ${step.stepNumber} was just recorded at another station.`);
	await audit('UPDATE', build, op, { operation: 'spu_build_serial', step: `${tabLabel(section)} step ${step.stepNumber}`, field, serial, partNumber: m?.partNumber ?? null });
	const fresh = await SpuBuild.findById(build._id).select('scans answers serials completedSteps spuId udi').lean() as any;
	await syncSerialsToSpu(fresh, fresh?.spuId);
	const left = fresh ? serialsLeft(step, fresh) : [];
	const next = fresh ? currentStep(section, fresh, wi) : null;
	return { kind: 'ok', message: `${field} serial number ${serial} recorded on ${buildLabel(build)}.${left.length ? ` Still needed: ${left.join(', ')}.` : next && next._id !== step._id ? ` Next: step ${next.stepNumber}.` : ''}` };
}

// ── part photos ─────────────────────────────────────────────────────────────
//
// A photo of the part, taken for one of a step's DHR fields. The route stores
// the image and reads it (part-photo-reader); the build keeps the photo and
// the read. Recording the serial number itself stays with recordSerial().

export type PartPhotoTarget = { build: any; section: any; step: WiStep; field: string; material: WiMaterial | null };

/** Check a photo has somewhere to go before it is stored or read. */
export async function partPhotoTarget(input: { buildId: string; sectionNumber: number; stepId: string; field: string }): Promise<PartPhotoTarget> {
	const build = await loadOpenBuild(input.buildId);
	const wi = await requireWi();
	const section = sectionOrThrow(wi, input.sectionNumber);
	const step = findStep(section, { stepId: input.stepId }) as WiStep | null;
	if (!step) throw new BuildError('That step is no longer in this section. Reload the page.');
	const field = (step.dhrFields ?? []).find((f) => f === input.field);
	if (!field) throw new BuildError(`Step ${step.stepNumber} has no "${input.field}" serial number to photograph. Reload the page.`);
	return { build, section, step, field, material: materialForField(step, field) ?? null };
}

export type PartPhotoInput = {
	url: string;
	storage: 'r2' | 'mongo';
	contentType: string;
	size: number;
	status: 'read' | 'unreadable' | 'failed';
	serialNumber: string | null;
	serialConfidence: 'high' | 'medium' | 'low' | null;
	numbers: { label: string; value: string }[];
	notes: string;
	readError: string | null;
	model: string | null;
};

export async function recordPartPhoto(target: PartPhotoTarget, photo: PartPhotoInput, op: BuildOperator): Promise<BuildOutcome & { photoId?: string; serialNumber?: string | null }> {
	const { build, section, step, field, material } = target;
	const _id = generateId();
	const now = new Date();
	const r = await SpuBuild.updateOne(
		{ _id: build._id, status: 'in_progress' },
		{
			$push: { partPhotos: { _id, stepId: step._id, sectionNumber: section.number, stepNumber: step.stepNumber, field, partNumber: material?.partNumber ?? null, partDefinitionId: material?.partDefinitionId ?? null, ...photo, operator: operatorDoc(op), uploadedAt: now } },
			$set: { lastActivityAt: now, lastActivityBy: op.name }
		}
	);
	if (!r.modifiedCount) throw new BuildError(`${buildLabel(build)} is no longer in progress. The photo was not kept.`);
	await audit('UPDATE', build, op, { operation: 'spu_build_part_photo', step: `${tabLabel(section)} step ${step.stepNumber}`, field, photoId: _id, url: photo.url, status: photo.status, serialRead: photo.serialNumber, numbersRead: photo.numbers.length, model: photo.model });
	if (photo.status === 'failed') return { kind: 'warn', message: `Photo saved. ${photo.readError ?? 'It could not be read.'} Type the ${field} serial number.`, photoId: _id };
	if (!photo.serialNumber) return { kind: 'warn', message: `Photo saved. No serial number found on it${photo.numbers.length ? `, ${photo.numbers.length} other number${photo.numbers.length === 1 ? '' : 's'} read` : ''}. Type the ${field} serial number.`, photoId: _id };
	return { kind: 'ok', message: `Read ${photo.serialNumber} from the photo. Check it against the part, then press Record.`, photoId: _id, serialNumber: photo.serialNumber };
}

export async function changeSerial(input: { buildId: string; stepId: string; field: string; reason: string }, op: BuildOperator): Promise<BuildOutcome> {
	const reason = cleanReason(input.reason);
	const build = await SpuBuild.findById(input.buildId).lean() as any;
	if (!build) throw new BuildError('That build no longer exists. Reload the page.');
	if (build.status === 'cancelled') throw new BuildError(`${buildLabel(build)} was cancelled. Nothing to change.`);
	const rec = (build.serials ?? []).find((x: any) => x.stepId === input.stepId && x.field === input.field);
	if (!rec) return warn(`That serial number isn't recorded on ${buildLabel(build)}. Nothing changed.`);
	await assertBucketFree(build);

	const wi = await getDeviceAssemblyWI();
	const home = wi?.sections.find((x: any) => x.steps.some((st: any) => st._id === input.stepId)) ?? null;
	const sectionStepIds: string[] = home ? home.steps.map((st: any) => st._id) : [input.stepId];
	const sectionWasDone = (build.completedSteps ?? []).some((c: any) => sectionStepIds.includes(c.stepId));
	const where = await stepLabel(rec.sectionNumber, rec.stepNumber);
	const now = new Date();
	const r = await SpuBuild.updateOne(
		{ _id: build._id, status: { $ne: 'cancelled' }, serials: { $elemMatch: { stepId: input.stepId, field: input.field } } },
		{
			$pull: { serials: { stepId: input.stepId, field: input.field }, completedSteps: { stepId: { $in: sectionStepIds } }, confirmations: { sectionNumber: rec.sectionNumber }, finalChecks: { sectionNumber: rec.sectionNumber } },
			$set: { lastActivityAt: now, lastActivityBy: op.name },
			$push: { corrections: { _id: generateId(), kind: 'change_serial', stepId: input.stepId, sectionNumber: rec.sectionNumber, stepNumber: rec.stepNumber, summary: `Cleared the ${rec.field} serial number ${rec.serial} on ${where}`, reason, operator: operatorDoc(op), at: now } }
		}
	);
	if (!r.modifiedCount) return warn(`That serial number isn't recorded on ${buildLabel(build)}. Nothing changed.`);
	const reopened = sectionWasDone ? await reopenIfCompleted(build, op, reason) : false;
	await audit('UPDATE', build, op, { operation: 'spu_build_change_serial', step: where, field: rec.field, was: rec.serial, reason });
	const fresh = await SpuBuild.findById(build._id).select('scans serials spuId').lean() as any;
	await syncSerialsToSpu(fresh, fresh?.spuId);
	return { kind: 'ok', message: `${rec.field} serial number cleared on ${where}. Enter it again.${sectionWasDone && home ? ` ${tabLabel(home)} needs confirming again.` : ''}${reopened ? ` ${buildLabel(build)} is back in progress.` : ''}` };
}

/** Move the build's SPU record to a new status, recording the transition (no-op for builds without an SPU). */
async function setSpuStatus(build: { spuId?: string | null; udi?: string | null }, op: BuildOperator, to: string, assemblyStatus: string | null, reason: string, extra: Record<string, unknown> = {}) {
	if (!build.spuId) return;
	const spu = await Spu.findById(build.spuId).select('status').lean() as any;
	if (!spu || spu.status === to) return;
	const now = new Date();
	await Spu.updateOne(
		{ _id: build.spuId },
		{
			$set: { status: to, ...(assemblyStatus ? { assemblyStatus } : {}), ...extra },
			$push: { statusTransitions: { _id: generateId(), from: spu.status ?? null, to, changedBy: { _id: op.user._id, username: op.user.username }, changedAt: now, reason } }
		}
	);
}

/** A UDI was allocated but the build never got off the ground: retire the SPU so the number is not left dangling as "assembling". */
async function abandonSpu(spuId: string, op: BuildOperator, reason: string) {
	try { await setSpuStatus({ spuId }, op, 'retired', null, reason); } catch (e) { console.error('[spu-build] abandonSpu', e); }
}

// ── scans ──────────────────────────────────────────────────────────────────

async function findLot(code: string): Promise<any | null> {
	const variants = [...new Set([code, code.toUpperCase(), code.toLowerCase()])];
	return ReceivingLot.findOne({
		$or: [{ lotId: { $in: variants } }, { bagBarcode: { $in: variants } }, { lotNumber: { $in: variants } }]
	}).select('_id lotId lotNumber bagBarcode status part').lean();
}

async function findPartByLabel(code: string): Promise<any | null> {
	return PartDefinition.findOne({
		$or: [{ partNumber: code.toUpperCase() }, { barcode: { $in: [code, code.toLowerCase()] } }, { altBarcodes: code.toLowerCase() }]
	}).select('partNumber name').lean();
}

/** The part this code is the OWN barcode of (its printed label or an extra label) — not a lot, not a typed part number. */
async function findPartByBarcode(code: string): Promise<any | null> {
	return PartDefinition.findOne({
		$or: [{ barcode: { $in: [code, code.toLowerCase(), code.toUpperCase()] } }, { altBarcodes: code.toLowerCase() }]
	}).select('_id partNumber name').lean();
}

const UNUSABLE_LOT = ['rejected', 'returned'];

/** Whether BIMS has a usable bag lot for this part (one not rejected or returned at receiving). */
async function partHasLot(partDefinitionId: string): Promise<boolean> {
	return Boolean(await ReceivingLot.exists({ 'part._id': partDefinitionId, status: { $nin: UNUSABLE_LOT } }));
}

/**
 * How each part can be recorded on Build SPUs: `lot` = it has a usable bag lot (scan the
 * bag's lot label); otherwise `barcode` = scan the part's own barcode; neither = the
 * step shows "Record Without Scan". Both of the latter still deduct from inventory.
 */
export async function partScanOptions(partDefinitionIds: string[]): Promise<Record<string, { lot: boolean; barcode: boolean }>> {
	const ids = [...new Set(partDefinitionIds.filter(Boolean))];
	if (!ids.length) return {};
	const [withLots, parts] = await Promise.all([
		ReceivingLot.distinct('part._id', { 'part._id': { $in: ids }, status: { $nin: UNUSABLE_LOT } }),
		PartDefinition.find({ _id: { $in: ids } }).select('barcode altBarcodes').lean()
	]);
	const lots = new Set((withLots as any[]).map(String));
	const out: Record<string, { lot: boolean; barcode: boolean }> = {};
	for (const p of parts as any[]) out[String(p._id)] = { lot: lots.has(String(p._id)), barcode: Boolean(p.barcode) || Boolean(p.altBarcodes?.length) };
	return out;
}

export type ScanSource = 'lot' | 'part_barcode' | 'manual' | 'uncatalogued';

/** A code that is some other kind of label, so it must never become a bucket. Null = none of these. */
async function whatElseIsIt(code: string): Promise<string | null> {
	if (/^BDG-/i.test(code)) return 'an operator badge';
	const variants = [...new Set([code, code.toUpperCase(), code.toLowerCase()])];
	const [lot, part, cart, tub] = await Promise.all([
		findLot(code),
		findPartByLabel(code),
		CartridgeRecord.exists({ _id: { $in: variants } }),
		resolveBucketId(code)
	]);
	if (lot) return `the lot label for ${lot.part?.partNumber ?? 'a part'}`;
	if (part) return String(part.partNumber).toUpperCase() === code.toUpperCase() ? 'a part number' : `the part label for ${part.partNumber}`;
	if (cart) return 'a cartridge label';
	if (tub) return `cartridge-line tub ${tub}`;
	return null;
}

export type ScanOutcome = BuildOutcome & {
	/** 'open': show this build. 'register-bucket': offer to add bucketCode as Bucket bucketNumber. */
	action?: 'open' | 'register-bucket';
	bucketCode?: string;
	bucketNumber?: number;
};

/**
 * Everything typed or scanned into the scan bar comes here, in this order:
 * a bucket holding an SPU in progress (opens it) → a registered bucket with no
 * SPU in it (starts the next SPU and opens it) → a bag's lot label (deduct
 * against the open build) → a badge, part, cartridge or tub label (explained,
 * nothing recorded) → any other QR code is offered as a new bucket.
 */
export async function handleScan(
	input: { code: string; buildId?: string | null; sectionNumber?: number | null },
	op: BuildOperator
): Promise<ScanOutcome> {
	const raw = input.code.trim();
	if (!raw) throw new BuildError('Scan the bucket barcode.');

	const code = normalizeBucketCode(raw);
	if (code) {
		const holderOf = () => SpuBuild.findOne({ bucketCode: code, status: 'in_progress' }).select('_id buildNumber bucketCode bucketNumber').lean() as any;
		const holder = await holderOf();
		if (holder) return { kind: 'ok', action: 'open', buildId: String(holder._id), bucketCode: holder.bucketCode, message: `${bucketLabel(holder)} scanned. Now working on ${buildLabel(holder)}.` };
		const bucket = await findBucket(code);
		if (bucket) {
			try {
				return { ...(await startBuild({ bucketId: String(bucket._id) }, op)), action: 'open', bucketCode: code };
			} catch (e) {
				// another station started this bucket in the same instant: open theirs
				const now = await holderOf();
				if (e instanceof BuildError && now) return { kind: 'ok', action: 'open', buildId: String(now._id), bucketCode: code, message: `${bucketLabel(now)} scanned. Now working on ${buildLabel(now)}.` };
				throw e;
			}
		}
	}

	// An operator badge: finishes the current step, or — once every step is finished — confirms the section as the second operator.
	if (isBadgeCode(raw)) {
		if (!input.buildId || input.sectionNumber == null) return warn(`${raw} is an operator badge. Open a build first, then scan it on the step you are finishing.`);
		return badgeOnStep({ buildId: input.buildId, sectionNumber: input.sectionNumber, badge: raw }, op);
	}

	const lot = await findLot(raw);
	if (lot) {
		if (!input.buildId || input.sectionNumber == null) return warn(`Scan the bucket barcode first, so ${lot.part?.partNumber ?? lotName(lot)} is deducted against the right SPU. Nothing deducted.`);
		return recordLotScan({ buildId: input.buildId, sectionNumber: input.sectionNumber, code: raw }, op, lot);
	}

	// A part with no bag lot in BIMS is scanned by its own barcode instead (still deducted, without a lot).
	if (input.buildId && input.sectionNumber != null) {
		const part = await findPartByBarcode(raw);
		if (part && !(await partHasLot(String(part._id)))) {
			return recordPartBarcodeScan({ buildId: input.buildId, sectionNumber: input.sectionNumber, code: raw }, op, part);
		}
	}

	const other = await whatElseIsIt(raw);
	if (other) {
		if (other === 'an operator badge') return warn(`${raw} is an operator badge. Use Change operator to switch who is building.`);
		const hint = input.buildId ? 'Scan the lot label on the bag the part came from.' : 'Scan the bucket barcode.';
		return warn(`${raw} is ${other}, not a bucket or lot label. ${hint} Nothing recorded.`);
	}

	if (!code) return warn(`${raw} doesn't look like a bucket barcode. Nothing recorded.`);
	return {
		kind: input.buildId ? 'warn' : 'ok',
		action: 'register-bucket',
		bucketCode: code,
		bucketNumber: await nextBucketNumber(),
		message: input.buildId ? `${raw} is not a bucket or a lot label in BIMS yet.` : ''
	};
}

/** Scan of the lot label on a parts bag, against the build and section on screen. */
export async function recordLotScan(
	input: { buildId: string; sectionNumber: number; code: string },
	op: BuildOperator,
	resolvedLot?: any
): Promise<BuildOutcome> {
	const code = input.code.trim();
	if (!code) throw new BuildError('Scan the lot label on the bag.');
	const build = await loadOpenBuild(input.buildId);
	const wi = await requireWi();
	const section = sectionOrThrow(wi, input.sectionNumber);
	const label = tabLabel(section);

	// Parts are scanned by the lot label on their bag; a part's own barcode only counts
	// when BIMS has no bag lot for that part (a typed part number never does).
	const lot = resolvedLot ?? await findLot(code);
	if (!lot) {
		const own = await findPartByBarcode(code);
		if (own && !(await partHasLot(String(own._id)))) return recordPartBarcodeScan(input, op, own);
		const part = await findPartByLabel(code) as any;
		if (part) {
			const what = String(part.partNumber).toUpperCase() === code.toUpperCase() ? `${part.partNumber} is a part number` : `${code} is the part label for ${part.partNumber}`;
			return warn(`${what}, not a lot label. Scan the lot label on the bag the part came from. Nothing deducted.`);
		}
		return warn(`${code} is not a lot label in BIMS. Scan the lot label on the bag. Nothing deducted.`);
	}
	if (lot.status === 'rejected' || lot.status === 'returned') {
		return warn(`Lot ${lotName(lot)} was ${lot.status} at receiving. Set it aside and use another bag. Nothing deducted.`);
	}

	const part = { partDefinitionId: lot.part?._id ?? null, partNumber: lot.part?.partNumber ?? null };
	const pn = part.partNumber || lot.part?.name || `Lot ${lotName(lot)}`;
	return routePart({ build, wi, section, part, pn, lot, scannedCode: code, source: 'lot' }, op);
}

/** Scan of a part's own barcode, for a part that has no bag lot in BIMS: deducted without a lot. */
async function recordPartBarcodeScan(input: { buildId: string; sectionNumber: number; code: string }, op: BuildOperator, own: any): Promise<BuildOutcome> {
	const build = await loadOpenBuild(input.buildId);
	const wi = await requireWi();
	const section = sectionOrThrow(wi, input.sectionNumber);
	const part = { partDefinitionId: String(own._id), partNumber: own.partNumber ?? null };
	return routePart({ build, wi, section, part, pn: own.partNumber || own.name, lot: null, scannedCode: input.code.trim(), source: 'part_barcode' }, op);
}

/** Put a scanned part on the current step (in step order), or say why it can't go there. */
async function routePart(
	args: { build: any; wi: any; section: any; part: { partDefinitionId: string | null; partNumber: string | null }; pn: string; lot: any | null; scannedCode: string; source: ScanSource },
	op: BuildOperator
): Promise<BuildOutcome> {
	const { build, wi, section, part, pn } = args;
	const label = tabLabel(section);
	const hit = findStepForPart(section, build, part, wi);
	const needs = (st: WiStep) => whatStepNeeds(st, build, wi);
	if (hit.kind === 'section-scanned') return warn(`Every part for ${label} is already scanned on ${buildLabel(build)}. Confirm ${label} complete at the end of its steps. Nothing deducted.`);
	if (hit.kind === 'out-of-order') return warn(`${pn} is for step ${hit.step.stepNumber}. Finish step ${hit.current.stepNumber} first: ${needs(hit.current)}. Nothing deducted.`);
	if (hit.kind === 'already-scanned') {
		const current = currentStep(section, build, wi);
		return warn(`${pn} is already scanned on ${buildLabel(build)}.${current ? ` Step ${current.stepNumber}: ${needs(current)}.` : ''} Nothing deducted.`);
	}
	if (hit.kind === 'not-in-section') {
		const elsewhere = sectionsUsingPart(wi, part).map((s) => tabLabel(s));
		return warn(elsewhere.length
			? `${pn} is not used in ${label}. It is used in ${elsewhere.join(', ')}. Nothing deducted.`
			: `${pn} is not a part on this work instruction. Nothing deducted.`);
	}
	return applyPart({ build, wi, section, step: hit.step, material: hit.material, lot: args.lot, scannedCode: args.scannedCode, source: args.source }, op);
}

/** What the current step is waiting on, as an instruction: "scan A, B" / "answer …" / "finish Cricut: Heat Shield". */
function whatStepNeeds(step: WiStep, build: any, wi: any): string {
	const need = stepNeed(step, build, wi);
	if (!need) return 'nothing';
	if (need.kind === 'parts') return `scan ${need.parts.map(partLabel).join(', ')}`;
	if (need.kind === 'serial') return `enter the ${need.fields.map((f) => `${f} serial number`).join(' and ')}`;
	if (need.kind === 'finish') return 'scan a badge to finish it';
	if (need.kind === 'answer') return `answer "${need.question}"`;
	const proc = wi.sections.find((x: any) => x._id === need.sectionId);
	return `finish ${proc ? tabLabel(proc) : 'its procedure'} and confirm it`;
}

/**
 * "Record Without Scan", offered on every part of the current step: a catalog part is deducted
 * from inventory without a lot (scanning its bag's lot label is what records the lot); a part
 * not in the catalog is only recorded.
 */
export async function recordWithoutScan(input: { buildId: string; sectionNumber: number; stepId: string; materialId: string }, op: BuildOperator): Promise<BuildOutcome> {
	const build = await loadOpenBuild(input.buildId);
	const wi = await requireWi();
	const section = sectionOrThrow(wi, input.sectionNumber);
	const step = findStep(section, { stepId: input.stepId });
	if (!step) throw new BuildError('That step is no longer in this section. Reload the page.');
	const material = partsOf(step).find((m) => m._id === input.materialId);
	if (!material) throw new BuildError('That part is no longer on this step. Reload the page.');
	const current = currentStep(section, build, wi);
	if (current && current._id !== step._id) throw new BuildError(`Finish step ${current.stepNumber} first, then record ${partLabel(material)} for step ${step.stepNumber}.`);
	return applyPart({ build, wi, section, step, material, lot: null, scannedCode: null, source: material.partDefinitionId ? 'manual' : 'uncatalogued' }, op);
}

async function applyPart(
	args: { build: any; wi: any; section: any; step: WiStep; material: WiMaterial; lot: any | null; scannedCode: string | null; source: ScanSource },
	op: BuildOperator
): Promise<BuildOutcome> {
	const { build, wi, section, step, material, lot } = args;
	const now = new Date();
	const scanId = generateId();
	const quantity = Number(material.quantity) > 0 ? Number(material.quantity) : 1;
	const unit = material.unit || 'ea';
	const lotLabel = lot ? lotName(lot) : null;
	// Catalog parts come off inventory however they were recorded (bag lot, own barcode, or by hand);
	// a part not in the catalog, or one set not to deduct, is only recorded.
	const willDeduct = deducts(material) && args.source !== 'uncatalogued';
	const pn = partLabel(material);

	// Claim the slot before touching stock, so a scanner that fires twice can never deduct twice.
	const claim = await SpuBuild.updateOne(
		{
			_id: build._id,
			status: 'in_progress',
			// an undone scan no longer holds its slot, so the part can be scanned again
			scans: { $not: { $elemMatch: { stepId: step._id, materialId: material._id, status: { $in: [...SLOT_HOLDING_STATUSES] } } } }
		},
		{
			$push: {
				scans: {
					_id: scanId,
					status: 'pending',
					stepId: step._id,
					sectionNumber: section.number,
					stepNumber: step.stepNumber,
					materialId: material._id,
					partDefinitionId: material.partDefinitionId ?? null,
					partNumber: material.partNumber ?? null,
					name: material.name,
					quantity,
					unit,
					deducted: false,
					scannedCode: args.scannedCode,
					receivingLotId: lot ? String(lot._id) : null,
					lotLabel,
					source: args.source,
					operator: operatorDoc(op),
					scannedAt: now
				}
			},
			$set: { lastActivityAt: now, lastActivityBy: op.name }
		}
	);
	if (!claim.modifiedCount) return warn(`${pn} was already recorded for step ${step.stepNumber} on ${buildLabel(build)}. Nothing deducted.`);

	let pull: { inventoryTransactionId: string; materialPullId: string; previousQuantity: number | null; newQuantity: number | null } | null = null;
	if (willDeduct) {
		try {
			const r = await pullMaterialsForStep({
				sectionNumber: section.number,
				stepId: step._id,
				items: [{ materialId: material._id, quantity }],
				unitsBuilt: 1,
				deviceSerial: null,
				notes: `SPU build ${buildLabel(build)} · ${bucketLabel(build)} · ${lot ? `lot ${lotLabel}` : args.source === 'manual' ? 'no bag lot, recorded without scan' : 'no bag lot, part barcode scanned'} · operator ${op.name}`,
				lotId: lot ? String(lot._id) : null,
				spuBuildId: String(build._id)
			}, op.user);
			pull = r.results[0];
		} catch (e) {
			await SpuBuild.updateOne({ _id: build._id }, { $pull: { scans: { _id: scanId } } });
			throw e;
		}
	}

	await SpuBuild.updateOne(
		{ _id: build._id, 'scans._id': scanId },
		{
			$set: {
				'scans.$.status': 'recorded',
				'scans.$.deducted': willDeduct,
				'scans.$.inventoryTransactionId': pull?.inventoryTransactionId ?? null,
				'scans.$.materialPullId': pull?.materialPullId ?? null,
				'scans.$.previousQuantity': pull?.previousQuantity ?? null,
				'scans.$.newQuantity': pull?.newQuantity ?? null
			}
		}
	);
	if (!willDeduct) {
		// Deducted scans are audited by pullMaterialsForStep; this covers the rest.
		await audit('UPDATE', build, op, {
			operation: 'spu_build_part_recorded',
			step: `${tabLabel(section)} step ${step.stepNumber}`,
			partNumber: material.partNumber ?? null,
			name: material.name,
			lot: lotLabel,
			reason: material.partDefinitionId ? 'material is set not to deduct from inventory' : 'part is not in the inventory catalog'
		});
	}

	// Say where to go next: the rest of this step, the next step, or the section's confirm button.
	const fresh = await SpuBuild.findById(build._id).select('scans answers serials completedSteps').lean() as any;
	const next = fresh ? currentStep(section, fresh, wi) : null;
	const label = tabLabel(section);
	const tail = !next
		? ` Every part for ${label} is in. Confirm ${label} complete at the end of its steps.`
		: next._id !== step._id ? ` Step ${step.stepNumber} is scanned. Next: step ${next.stepNumber}.` : '';

	if (!willDeduct) {
		const why = material.partDefinitionId ? 'it is set not to deduct from inventory' : 'it is not linked to the inventory catalog';
		return { kind: 'warn', message: `${pn} recorded for step ${step.stepNumber} on ${buildLabel(build)}, but ${why}, so nothing was deducted.${tail}` };
	}
	const after = pull?.newQuantity;
	const from = lotLabel ? ` from ${lotLabel}` : '';
	const noLot = lotLabel ? '' : ', no bag lot';
	if (after != null && after < 0) {
		return { kind: 'warn', message: `${pn}: deducted ${quantity} ${unit}${from}${noLot}. Stock is now ${after}, so inventory is short.${tail}` };
	}
	return { kind: 'ok', message: `${pn}: deducted ${quantity} ${unit}${from} (${pull?.previousQuantity} → ${after})${noLot}.${tail}` };
}

// ── sections ───────────────────────────────────────────────────────────────

/**
 * The operator confirms a whole section done (Setup, Sub-Assembly 1, …) with one
 * button at the end of its steps, once every part in it is scanned. That marks
 * all of its steps complete; when every section is confirmed, the SPU is complete.
 */
// ── badge-finished steps and second-operator section confirmation ──────────
//
// Every step is closed by a badge scan (how 'badge') once its parts, serials
// and question are done; a section is confirmed only when a DIFFERENT
// operator's badge is scanned after its last step (build.confirmations).

async function badgeOperator(code: string): Promise<{ holder: BadgeHolder; doc: { name: string; userId: string; username: string; badgeCode: string } }> {
	const holder = await resolveBadge(code);
	if (!badgeHolderCan(holder, 'spu:write')) throw new BuildError(`${holder.displayName} is not allowed to build SPUs.`);
	return { holder, doc: { name: holder.displayName, userId: holder.user._id, username: holder.user.username, badgeCode: holder.code } };
}

export async function finishStep(input: { buildId: string; sectionNumber: number; stepId: string; badge: string }, op: BuildOperator): Promise<BuildOutcome & { next?: number | null }> {
	if (!input.badge?.trim()) throw new BuildError('Scan your badge to finish the step.');
	const { doc: by } = await badgeOperator(input.badge);
	const build = await loadOpenBuild(input.buildId);
	const wi = await requireWi();
	const section = sectionOrThrow(wi, input.sectionNumber);
	const step = findStep(section, { stepId: input.stepId }) as WiStep | null;
	if (!step) throw new BuildError('That step is no longer in this section. Reload the page.');
	if (doneStepIds(build).has(step._id)) return warn(`Step ${step.stepNumber} is already finished.`);
	const current = currentStep(section, build, wi);
	if (current && current._id !== step._id) throw new BuildError(`Finish step ${current.stepNumber} first: ${whatStepNeeds(current, build, wi)}.`);
	const need = stepNeed(step, build, wi);
	if (need && need.kind !== 'finish') throw new BuildError(`Step ${step.stepNumber} isn't done yet: ${whatStepNeeds(step, build, wi)}.`);

	const now = new Date();
	const r = await SpuBuild.updateOne(
		{ _id: build._id, status: 'in_progress', 'completedSteps.stepId': { $ne: step._id } },
		{
			$push: { completedSteps: { stepId: step._id, sectionNumber: section.number, stepNumber: step.stepNumber, how: 'badge', operator: by, completedAt: now } },
			$set: { lastActivityAt: now, lastActivityBy: by.name }
		}
	);
	if (!r.modifiedCount) return warn(`Step ${step.stepNumber} was just finished at another station.`);
	await audit('UPDATE', build, op, { operation: 'spu_build_step_done', step: `${tabLabel(section)} step ${step.stepNumber}`, by: by.name, badge: by.badgeCode });
	const fresh = await SpuBuild.findById(build._id).select('scans answers serials completedSteps confirmations finalChecks').lean() as any;
	const next = fresh ? currentStep(section, fresh, wi) : null;
	const unchecked = fresh && finalSubassembly(wi)?.number === section.number ? checksLeft(wi, fresh) : [];
	const then = unchecked.length ? `check ${listOf(unchecked.map(tabLabel))}, then scan a second operator's badge to confirm it.` : `scan a second operator's badge to confirm it.`;
	return {
		kind: 'ok',
		message: `Step ${step.stepNumber} finished by ${by.name}.${next ? ` Next: step ${next.stepNumber}.` : ` Every step in ${tabLabel(section)} is finished — ${then}`}`,
		next: next?.stepNumber ?? null
	};
}

/** A badge scanned into a step's box: finishes the current step, or confirms the section once every step is finished. */
async function badgeOnStep(input: { buildId: string; sectionNumber: number; badge: string }, op: BuildOperator): Promise<ScanOutcome> {
	const build = await loadOpenBuild(input.buildId);
	const wi = await requireWi();
	const section = sectionOrThrow(wi, input.sectionNumber);
	const current = currentStep(section, build, wi);
	if (current) {
		const need = stepNeed(current, build, wi);
		if (need?.kind === 'finish') return finishStep({ buildId: input.buildId, sectionNumber: input.sectionNumber, stepId: current._id, badge: input.badge }, op);
		return warn(`Step ${current.stepNumber} isn't ready to finish: ${whatStepNeeds(current, build, wi)}. Badge not recorded.`);
	}
	if (sectionConfirmed(section, build)) return warn(`${tabLabel(section)} is already confirmed. Badge not recorded.`);
	if (section.type === 'setup') return warn(`${tabLabel(section)} needs no badge — use Confirm ${tabLabel(section)} Complete. Badge not recorded.`);
	return completeSection({ buildId: input.buildId, sectionNumber: input.sectionNumber, verifierBadge: input.badge }, op);
}

export async function completeSection(input: { buildId: string; sectionNumber: number; verifierBadge?: string | null }, op: BuildOperator): Promise<BuildOutcome & { openSection?: number; completed?: boolean; udi?: string | null; spuId?: string | null }> {
	const build = await loadOpenBuild(input.buildId);
	const wi = await requireWi();
	const section = sectionOrThrow(wi, input.sectionNumber);
	const label = tabLabel(section);
	if (!section.steps.length) throw new BuildError(`${label} has no steps to confirm.`);
	if (sectionConfirmed(section, build)) return warn(`${label} is already confirmed complete on ${buildLabel(build)}.`);
	if (section.type === 'procedure' && !neededProcedureIds(wi, build).has(section._id)) {
		throw new BuildError(`${label} isn't needed for ${buildLabel(build)}: nobody answered No to the question that leads here.`);
	}

	// Every part must be recorded — a scan still in flight doesn't count yet.
	const recorded = scannedKeys(build, { recordedOnly: true });
	const unfinished = section.steps.find((st: WiStep) => partsOf(st).some((m) => !recorded.has(scanKey(st._id, m._id))));
	if (unfinished) {
		const left = partsOf(unfinished).filter((m) => !recorded.has(scanKey(unfinished._id, m._id))).map(partLabel).join(', ');
		throw new BuildError(`${label} isn't finished: step ${unfinished.stepNumber} still needs ${left}. Scan every part before confirming.`);
	}
	// Every step finished (parts scanned, serials typed, question answered, badge scanned).
	const waiting = section.steps.find((st: WiStep) => stepNeed(st, build, wi) != null);
	if (waiting) throw new BuildError(`${label} isn't finished: step ${waiting.stepNumber}, ${whatStepNeeds(waiting, build, wi)}.`);

	// The final sub-assembly waits for the check of every sub-assembly before it.
	if (finalSubassembly(wi)?.number === section.number) {
		const unchecked = checksLeft(wi, build);
		if (unchecked.length) throw new BuildError(`${label} can't be confirmed yet: check ${listOf(unchecked.map(tabLabel))} first.`);
	}

	// Setup has no badges: the operator's own confirmation marks every step done (how 'section').
	if (section.type === 'setup') {
		const now = new Date();
		const done = doneStepIds(build);
		const entries = section.steps
			.filter((st: WiStep) => !done.has(st._id))
			.map((st: WiStep) => ({ stepId: st._id, sectionNumber: section.number, stepNumber: st.stepNumber, how: 'section', operator: operatorDoc(op), completedAt: now }));
		const r0 = await SpuBuild.updateOne(
			{ _id: build._id, status: 'in_progress', 'completedSteps.stepId': { $nin: entries.map((e: any) => e.stepId) } },
			{ $push: { completedSteps: { $each: entries } }, $set: { lastActivityAt: now, lastActivityBy: op.name } }
		);
		if (!r0.modifiedCount) return warn(`${label} was just confirmed on ${buildLabel(build)}.`);
		await audit('UPDATE', build, op, { operation: 'spu_build_section_done', section: label, steps: section.steps.length });
		const finished0 = await completeBuildIfDone(build, wi, op, now);
		if (finished0) return { kind: 'ok', message: `${label} confirmed complete. ${buildLabel(build)} is complete — on to SPU Validation.`, completed: true, udi: build.udi ?? null, spuId: build.spuId ?? null };
		return { kind: 'ok', message: `${label} confirmed complete on ${buildLabel(build)}.` };
	}

	// Confirmation is a second pair of eyes: a different operator's badge.
	if (!input.verifierBadge?.trim()) throw new BuildError(`Scan a second operator's badge to confirm ${label}.`);
	const { holder, doc: verifier } = await badgeOperator(input.verifierBadge);
	if (holder.user._id === op.user._id || (op.badgeCode && holder.code === op.badgeCode)) {
		throw new BuildError(`${label} must be confirmed by a second operator — ${holder.displayName} is the one building. Ask someone else to scan their badge.`);
	}
	const finishers = new Set((build.completedSteps ?? []).filter((c: any) => section.steps.some((st: WiStep) => st._id === c.stepId)).map((c: any) => c.operator?.userId).filter(Boolean));
	if (finishers.size === 1 && finishers.has(holder.user._id)) {
		throw new BuildError(`${holder.displayName} finished every step in ${label}, so someone else has to confirm it.`);
	}

	const now = new Date();
	const r = await SpuBuild.updateOne(
		{ _id: build._id, status: 'in_progress', 'confirmations.sectionNumber': { $ne: section.number } },
		{
			$push: { confirmations: { sectionNumber: section.number, confirmedBy: operatorDoc(op), verifiedBy: verifier, at: now } },
			$set: { lastActivityAt: now, lastActivityBy: op.name }
		}
	);
	if (!r.modifiedCount) return warn(`${label} was just confirmed on ${buildLabel(build)}.`);
	await audit('UPDATE', build, op, { operation: 'spu_build_section_done', section: label, steps: section.steps.length, verifiedBy: verifier.name, verifierBadge: verifier.badgeCode });
	const finished = await completeBuildIfDone(build, wi, op, now);
	// The last section closes the build: the page sends the operator straight on to SPU Validation.
	if (finished) return { kind: 'ok', message: `${label} confirmed complete. ${buildLabel(build)} is complete — on to SPU Validation.`, completed: true, udi: build.udi ?? null, spuId: build.spuId ?? null };
	// A procedure done: send the operator back to the step whose question led here.
	if (section.type === 'procedure') {
		const from = wi.sections.find((x: any) => x.steps.some((st: any) => st.branch?.noSectionId === section._id && answerFor(build, st._id) === 'no'));
		const step = from?.steps.find((st: any) => st.branch?.noSectionId === section._id);
		if (from && step) return { kind: 'ok', message: `${label} confirmed complete. Back to ${tabLabel(from)} step ${step.stepNumber}.`, openSection: from.number };
	}
	// Everything confirmed but a check is missing (a sub-assembly was reopened after the final one was confirmed).
	const nowBuild = { ...build, confirmations: [...(build.confirmations ?? []), { sectionNumber: section.number }] };
	const final = finalSubassembly(wi);
	const unchecked = checksLeft(wi, nowBuild);
	if (final && unchecked.length && sectionConfirmed(final, nowBuild)) {
		return { kind: 'ok', message: `${label} confirmed complete. Check ${listOf(unchecked.map(tabLabel))} on the ${tabLabel(final)} tab to complete ${buildLabel(build)}.`, openSection: final.number };
	}
	return { kind: 'ok', message: `${label} confirmed complete on ${buildLabel(build)}.` };
}

/** "Sub-Assembly 1, Sub-Assembly 2 and Sub-Assembly 3". */
function listOf(names: string[]): string {
	return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/**
 * The check of an earlier sub-assembly before the final one is confirmed: the
 * operator looks the finished sub-assembly over again and it is recorded
 * against them (build.finalChecks). Only a confirmed sub-assembly can be
 * checked, and the check is cleared whenever that sub-assembly is opened again.
 */
export async function checkSection(input: { buildId: string; sectionNumber: number }, op: BuildOperator): Promise<BuildOutcome & { completed?: boolean; udi?: string | null; spuId?: string | null }> {
	const build = await loadOpenBuild(input.buildId);
	const wi = await requireWi();
	const section = sectionOrThrow(wi, input.sectionNumber);
	const label = tabLabel(section);
	const final = finalSubassembly(wi);
	if (!final || !sectionsToCheck(wi).some((s) => s.number === section.number)) throw new BuildError(`${label} has no check to record.`);
	if (!sectionConfirmed(section, build)) throw new BuildError(`${label} isn't confirmed complete yet. Confirm it before checking it.`);
	if (sectionChecked(section, build)) return warn(`${label} is already checked on ${buildLabel(build)}.`);

	const now = new Date();
	// A check left behind by an older confirmation is replaced, never doubled.
	await SpuBuild.updateOne({ _id: build._id, status: 'in_progress' }, { $pull: { finalChecks: { sectionNumber: section.number } } });
	const r = await SpuBuild.updateOne(
		{ _id: build._id, status: 'in_progress', 'finalChecks.sectionNumber': { $ne: section.number } },
		{
			$push: { finalChecks: { sectionNumber: section.number, checkedBy: operatorDoc(op), at: now } },
			$set: { lastActivityAt: now, lastActivityBy: op.name }
		}
	);
	if (!r.modifiedCount) return warn(`${label} was just checked on ${buildLabel(build)}.`);
	await audit('UPDATE', build, op, { operation: 'spu_build_final_check', section: label, before: tabLabel(final) });
	// A build whose final sub-assembly was confirmed before this check existed closes on its last check.
	if (await completeBuildIfDone(build, wi, op, now)) {
		return { kind: 'ok', message: `${label} checked. ${buildLabel(build)} is complete — on to SPU Validation.`, completed: true, udi: build.udi ?? null, spuId: build.spuId ?? null };
	}
	const fresh = await SpuBuild.findById(build._id).select('completedSteps confirmations finalChecks').lean() as any;
	const left = fresh ? checksLeft(wi, fresh) : [];
	return { kind: 'ok', message: `${label} checked by ${op.name}.${left.length ? ` Still to check: ${listOf(left.map(tabLabel))}.` : ` ${tabLabel(final)} can be confirmed once its steps are finished.`}` };
}

// ── Yes/No questions ───────────────────────────────────────────────────────

/**
 * The operator answers a step's Yes/No question (WI step.branch), in step order.
 * Yes: the step is done. No: the step's procedure (e.g. Cricut: Heat Shield)
 * becomes part of this SPU and opens; the step waits until it is confirmed.
 */
export async function answerQuestion(
	input: { buildId: string; sectionNumber: number; stepId: string; answer: string },
	op: BuildOperator
): Promise<BuildOutcome & { openSection?: number }> {
	const answer = input.answer === 'yes' ? 'yes' : input.answer === 'no' ? 'no' : null;
	if (!answer) throw new BuildError('Answer Yes or No.');
	const build = await loadOpenBuild(input.buildId);
	const wi = await requireWi();
	const section = sectionOrThrow(wi, input.sectionNumber);
	const step = findStep(section, { stepId: input.stepId });
	if (!step) throw new BuildError('That step is no longer in this section. Reload the page.');
	if (!step.branch) throw new BuildError(`Step ${step.stepNumber} has no Yes/No question. Reload the page.`);
	const given = answerFor(build, step._id);
	if (given) return warn(`Step ${step.stepNumber} is already answered ${given === 'yes' ? 'Yes' : 'No'}. Use Change Answer to change it.`);
	const current = currentStep(section, build, wi);
	if (current && current._id !== step._id) throw new BuildError(`Finish step ${current.stepNumber} first: ${whatStepNeeds(current, build, wi)}.`);
	const proc = wi.sections.find((x: any) => x._id === step.branch.noSectionId) ?? null;
	if (answer === 'no' && !proc) throw new BuildError('The procedure for No is no longer on the work instruction. Ask an editor to fix this step\'s question.');

	const now = new Date();
	const r = await SpuBuild.updateOne(
		{ _id: build._id, status: 'in_progress', 'answers.stepId': { $ne: step._id } },
		{
			$push: { answers: { stepId: step._id, sectionNumber: section.number, stepNumber: step.stepNumber, question: step.branch.question, answer, noSectionId: step.branch.noSectionId, operator: operatorDoc(op), answeredAt: now } },
			$set: { lastActivityAt: now, lastActivityBy: op.name }
		}
	);
	if (!r.modifiedCount) return warn(`Step ${step.stepNumber} was just answered at another station.`);
	await audit('UPDATE', build, op, { operation: 'spu_build_answer', step: `${tabLabel(section)} step ${step.stepNumber}`, question: step.branch.question, answer });

	if (answer === 'no') {
		return { kind: 'ok', message: `No: do ${tabLabel(proc)} now, then come back to ${tabLabel(section)} step ${step.stepNumber}.`, openSection: proc.number };
	}
	const fresh = await SpuBuild.findById(build._id).select('scans answers serials completedSteps').lean() as any;
	const next = fresh ? currentStep(section, fresh, wi) : null;
	const label = tabLabel(section);
	return { kind: 'ok', message: `Yes: step ${step.stepNumber} is done.${next ? ` Next: step ${next.stepNumber}.` : ` Confirm ${label} complete at the end of its steps.`}` };
}

/** Clear a Yes/No answer so the question is asked again (answered wrong). Its section reopens if it was confirmed. */
export async function changeAnswer(input: { buildId: string; stepId: string; reason: string }, op: BuildOperator): Promise<BuildOutcome> {
	const reason = cleanReason(input.reason);
	const build = await SpuBuild.findById(input.buildId).lean() as any;
	if (!build) throw new BuildError('That build no longer exists. Reload the page.');
	if (build.status === 'cancelled') throw new BuildError(`${buildLabel(build)} was cancelled. Nothing to change.`);
	const rec = (build.answers ?? []).find((a: any) => a.stepId === input.stepId);
	if (!rec) return warn(`That question isn't answered on ${buildLabel(build)}. Nothing changed.`);
	await assertBucketFree(build);

	const wi = await getDeviceAssemblyWI();
	const home = wi?.sections.find((x: any) => x.steps.some((st: any) => st._id === input.stepId)) ?? null;
	const sectionStepIds: string[] = home ? home.steps.map((st: any) => st._id) : [input.stepId];
	const sectionWasDone = (build.completedSteps ?? []).some((c: any) => sectionStepIds.includes(c.stepId));
	const where = await stepLabel(rec.sectionNumber, rec.stepNumber);
	const now = new Date();
	const r = await SpuBuild.updateOne(
		{ _id: build._id, status: { $ne: 'cancelled' }, 'answers.stepId': input.stepId },
		{
			$pull: { answers: { stepId: input.stepId }, completedSteps: { stepId: { $in: sectionStepIds } }, confirmations: { sectionNumber: rec.sectionNumber }, finalChecks: { sectionNumber: rec.sectionNumber } },
			$set: { lastActivityAt: now, lastActivityBy: op.name },
			$push: { corrections: { _id: generateId(), kind: 'change_answer', stepId: input.stepId, sectionNumber: rec.sectionNumber, stepNumber: rec.stepNumber, summary: `Cleared the ${rec.answer === 'yes' ? 'Yes' : 'No'} answer on ${where}`, reason, operator: operatorDoc(op), at: now } }
		}
	);
	if (!r.modifiedCount) return warn(`That question isn't answered on ${buildLabel(build)}. Nothing changed.`);
	const reopened = sectionWasDone ? await reopenIfCompleted(build, op, reason) : false;
	await audit('UPDATE', build, op, { operation: 'spu_build_change_answer', step: where, was: rec.answer, reason });
	return {
		kind: 'ok',
		message: `Answer cleared on ${where}. Answer the question again.${sectionWasDone && home ? ` ${tabLabel(home)} needs confirming again.` : ''}${reopened ? ` ${buildLabel(build)} is back in progress.` : ''}`
	};
}

async function completeBuildIfDone(build: any, wi: any, op: BuildOperator, now: Date): Promise<boolean> {
	const after = await SpuBuild.findById(build._id).select('completedSteps status answers serials confirmations finalChecks').lean() as any;
	const { done, total } = buildProgress(wi, after);
	if (total === 0 || done < total) return false;
	if (!requiredSections(wi, after).every((sec: any) => sectionConfirmed(sec, after))) return false;
	if (checksLeft(wi, after).length) return false;
	const closed = await SpuBuild.updateOne({ _id: build._id, status: 'in_progress' }, { $set: { status: 'completed', completedAt: now } });
	if (closed.modifiedCount) {
		await audit('UPDATE', build, op, { operation: 'spu_build_complete', steps: total });
		await syncSerialsToSpu(await SpuBuild.findById(build._id).select('scans serials spuId').lean(), build.spuId);
		await setSpuStatus(build, op, 'validating', 'completed', 'build_completed', { 'assembly.completedAt': now });
	}
	return closed.modifiedCount > 0;
}

// ── corrections ────────────────────────────────────────────────────────────
//
// Nothing is erased. An undone scan stays on the build marked 'undone' with its
// reason; its stock comes back through a NEW reversing transaction (the original
// InventoryTransaction and DeviceAssemblyMaterialPull are immutable), written the
// way bucket-service retracts: a negative 'consumption' row on the same lot with
// the retracted* fields set, so per-lot consumption sums net out. Every
// correction is also appended to build.corrections and the AuditLog.

const REASON_MAX = 200;

function cleanReason(raw: string | null | undefined): string {
	const reason = String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, REASON_MAX);
	if (!reason) throw new BuildError('Say why, so the record shows what happened.');
	return reason;
}

function scanLabel(scan: any): string {
	return scan.partNumber || scan.name || 'Part';
}

async function stepLabel(sectionNumber: number | null, stepNumber: number | null): Promise<string> {
	const wi = await getDeviceAssemblyWI();
	const section = wi && sectionNumber != null ? findSection(wi, sectionNumber) : null;
	return `${section ? tabLabel(section) : `Section ${sectionNumber}`} step ${stepNumber}`;
}

/** Refuse to reopen a completed build whose bucket another build has since taken. */
async function assertBucketFree(build: any): Promise<void> {
	if (build.status !== 'completed') return;
	const holder = await SpuBuild.findOne({ bucketCode: build.bucketCode, status: 'in_progress', _id: { $ne: build._id } }).select('buildNumber').lean() as any;
	if (holder) throw new BuildError(`${bucketLabel(build)} now holds ${buildLabel(holder)}, so ${buildLabel(build)} can't be reopened. Nothing changed.`);
}

/** A completed build goes back to in progress once one of its steps is open again. */
async function reopenIfCompleted(build: any, op: BuildOperator, reason: string): Promise<boolean> {
	if (build.status !== 'completed') return false;
	try {
		const r = await SpuBuild.updateOne(
			{ _id: build._id, status: 'completed' },
			{
				$set: { status: 'in_progress', completedAt: null },
				$push: { corrections: { _id: generateId(), kind: 'reopen_build', summary: `${buildLabel(build)} reopened`, reason, operator: operatorDoc(op), at: new Date() } }
			}
		);
		if (r.modifiedCount) await setSpuStatus(build, op, 'assembling', 'in_progress', `build_reopened: ${reason}`, { 'assembly.completedAt': null });
		return r.modifiedCount > 0;
	} catch (e: any) {
		if (e?.code === 11000) return false; // bucket reused in the same instant; the build stays closed
		throw e;
	}
}

/** Put a deducted scan's quantity back on the shelf. Returns null when nothing had been deducted. */
async function returnToStock(build: any, scan: any, op: BuildOperator, reason: string) {
	const quantity = Number(scan.quantity) || 0;
	if (!scan.deducted || !scan.partDefinitionId || !(quantity > 0)) return null;
	const part = await PartDefinition.findOneAndUpdate(
		{ _id: scan.partDefinitionId },
		{ $inc: { inventoryCount: quantity } },
		{ returnDocument: 'after', lean: true }
	) as any;
	if (!part) throw new BuildError(`${scanLabel(scan)} is no longer in the parts catalog, so its stock can't be returned.`);
	const newQuantity = Number(part.inventoryCount ?? 0);
	const previousQuantity = newQuantity - quantity;
	const now = new Date();
	const note = `Undo of SPU build ${buildLabel(build)} scan (${bucketLabel(build)}, ${scanLabel(scan)}, lot ${scan.lotLabel ?? '—'}): ${reason} · operator ${op.name}`;

	const transactionId = generateId();
	await InventoryTransaction.create({
		_id: transactionId,
		transactionType: 'consumption',
		partDefinitionId: scan.partDefinitionId,
		lotId: scan.receivingLotId ?? undefined,
		quantity: -quantity,
		previousQuantity,
		newQuantity,
		operatorId: op.user._id,
		operatorUsername: op.user.username,
		performedBy: op.user.username,
		performedAt: now,
		notes: note,
		reason: note,
		retractedBy: op.user.username,
		retractedAt: now,
		retractionReason: reason
	});

	const original = scan.materialPullId ? await DeviceAssemblyMaterialPull.findById(scan.materialPullId).lean() as any : null;
	const pullId = generateId();
	await DeviceAssemblyMaterialPull.create({
		_id: pullId,
		wiId: original?.wiId ?? build.wiId ?? 'unknown',
		wiVersion: original?.wiVersion ?? null,
		sectionNumber: scan.sectionNumber ?? original?.sectionNumber ?? 0,
		sectionTitle: original?.sectionTitle ?? '',
		stepId: scan.stepId,
		stepNumber: scan.stepNumber ?? original?.stepNumber ?? 0,
		materialId: scan.materialId,
		partDefinitionId: scan.partDefinitionId,
		partNumber: scan.partNumber ?? null,
		name: scan.name ?? '',
		quantity: -quantity,
		unit: scan.unit ?? 'ea',
		unitsBuilt: 1,
		deviceSerial: null,
		spuBuildId: String(build._id),
		lotId: scan.receivingLotId ?? null,
		reversesPullId: scan.materialPullId ?? null,
		inventoryTransactionId: transactionId,
		previousQuantity,
		newQuantity,
		performedBy: op.user,
		performedAt: now,
		notes: note
	});
	return { transactionId, pullId, previousQuantity, newQuantity, quantity };
}

/** Claim a recorded scan for undo (recorded → undoing), so two taps can't return the stock twice. */
async function claimForUndo(buildId: string, scanId: string): Promise<boolean> {
	const r = await SpuBuild.updateOne(
		{ _id: buildId, scans: { $elemMatch: { _id: scanId, status: 'recorded' } } },
		{ $set: { 'scans.$.status': 'undoing' } }
	);
	return r.modifiedCount > 0;
}

async function releaseUndoClaim(buildId: string, scanId: string) {
	await SpuBuild.updateOne({ _id: buildId, scans: { $elemMatch: { _id: scanId, status: 'undoing' } } }, { $set: { 'scans.$.status': 'recorded' } });
}

function undoneFields(op: BuildOperator, reason: string, ret: Awaited<ReturnType<typeof returnToStock>>, at: Date) {
	return {
		'scans.$.status': 'undone',
		'scans.$.undoneAt': at,
		'scans.$.undoneBy': operatorDoc(op),
		'scans.$.undoReason': reason,
		'scans.$.reversalTransactionId': ret?.transactionId ?? null,
		'scans.$.reversalPullId': ret?.pullId ?? null,
		'scans.$.returnedQuantity': ret?.newQuantity ?? null
	};
}

/**
 * Undo one scan: its quantity goes back in stock, its step is open again, and
 * the part can be scanned again. Works on a completed build (which reopens) and
 * on a cancelled one (stock only — for parts left deducted when it was cancelled).
 */
export async function undoScan(input: { buildId: string; scanId: string; reason: string }, op: BuildOperator): Promise<BuildOutcome> {
	const reason = cleanReason(input.reason);
	const build = await SpuBuild.findById(input.buildId).lean() as any;
	if (!build) throw new BuildError('That build no longer exists. Reload the page.');
	const scan = (build.scans ?? []).find((s: any) => s._id === input.scanId);
	if (!scan) throw new BuildError('That scan is no longer on this build. Reload the page.');
	const pn = scanLabel(scan);
	if (scan.status === 'undone' || scan.status === 'undoing') return warn(`${pn} on ${buildLabel(build)} was already undone. Nothing changed.`);
	if (scan.status !== 'recorded') throw new BuildError(`${pn} is still being recorded. Wait a moment, then try again.`);
	await assertBucketFree(build);

	if (!(await claimForUndo(build._id, scan._id))) return warn(`${pn} on ${buildLabel(build)} was already undone. Nothing changed.`);
	let ret: Awaited<ReturnType<typeof returnToStock>> = null;
	try {
		ret = await returnToStock(build, scan, op, reason);
	} catch (e) {
		await releaseUndoClaim(build._id, scan._id);
		throw e;
	}

	const now = new Date();
	const where = await stepLabel(scan.sectionNumber, scan.stepNumber);
	// A confirmed section is no longer finished once one of its parts is out: it reopens.
	const wi = await getDeviceAssemblyWI();
	const home = wi?.sections.find((s: any) => s.steps.some((st: any) => st._id === scan.stepId)) ?? null;
	const sectionStepIds: string[] = home ? home.steps.map((st: any) => st._id) : [scan.stepId];
	const sectionName = home ? tabLabel(home) : 'Its section';
	const sectionWasDone = build.status !== 'cancelled' && (build.completedSteps ?? []).some((c: any) => sectionStepIds.includes(c.stepId));
	const summary = `Undid ${pn} for ${where}${ret ? `: ${ret.quantity} ${scan.unit ?? 'ea'} back in stock (${ret.previousQuantity} → ${ret.newQuantity})` : ' (nothing had been deducted)'}`;
	await SpuBuild.updateOne(
		{ _id: build._id, 'scans._id': scan._id },
		{
			$set: { ...undoneFields(op, reason, ret, now), lastActivityAt: now, lastActivityBy: op.name },
			...(build.status !== 'cancelled' ? { $pull: { completedSteps: { stepId: { $in: sectionStepIds } }, finalChecks: { sectionNumber: home?.number ?? scan.sectionNumber } } } : {}),
			$push: { corrections: { _id: generateId(), kind: 'undo_scan', scanId: scan._id, stepId: scan.stepId, sectionNumber: scan.sectionNumber, stepNumber: scan.stepNumber, summary, reason, operator: operatorDoc(op), at: now } }
		}
	);
	const reopened = sectionWasDone ? await reopenIfCompleted(build, op, reason) : false;
	await audit('UPDATE', build, op, {
		operation: 'spu_build_undo_scan',
		step: where,
		partNumber: scan.partNumber ?? null,
		lot: scan.lotLabel ?? null,
		returned: ret ? { quantity: ret.quantity, from: ret.previousQuantity, to: ret.newQuantity, inventoryTransactionId: ret.transactionId } : null,
		reason
	});

	const again = scan.receivingLotId ? 'Scan it again' : 'Record it again';
	const tail = `${build.status !== 'cancelled' ? ` ${again} for step ${scan.stepNumber}.` : ''}${sectionWasDone ? ` ${sectionName} is open again; confirm it again once its parts are in.` : ''}${reopened ? ` ${buildLabel(build)} is back in progress.` : ''}`;
	return ret
		? { kind: 'ok', message: `Undid ${pn} on ${buildLabel(build)}: ${ret.quantity} ${scan.unit ?? 'ea'} back in stock (${ret.previousQuantity} → ${ret.newQuantity}).${tail}` }
		: { kind: 'ok', message: `Undid ${pn} on ${buildLabel(build)}. Nothing had been deducted, so stock is unchanged.${tail}` };
}

/** Take back a section confirmation (confirmed by mistake, or work has to be redone). Its scans stay. */
export async function reopenSection(input: { buildId: string; sectionNumber: number; reason: string }, op: BuildOperator): Promise<BuildOutcome> {
	const reason = cleanReason(input.reason);
	const build = await SpuBuild.findById(input.buildId).lean() as any;
	if (!build) throw new BuildError('That build no longer exists. Reload the page.');
	if (build.status === 'cancelled') throw new BuildError(`${buildLabel(build)} was cancelled. Nothing to reopen.`);
	const wi = await requireWi();
	const section = sectionOrThrow(wi, input.sectionNumber);
	const label = tabLabel(section);
	const ids: string[] = section.steps.map((st: WiStep) => st._id);
	if (!sectionConfirmed(section, build) && !(build.completedSteps ?? []).some((c: any) => ids.includes(c.stepId))) return warn(`${label} is not confirmed on ${buildLabel(build)}. Nothing changed.`);
	await assertBucketFree(build);

	const now = new Date();
	const r = await SpuBuild.updateOne(
		{ _id: build._id, status: { $ne: 'cancelled' }, $or: [{ 'completedSteps.stepId': { $in: ids } }, { 'confirmations.sectionNumber': section.number }] },
		{
			$pull: { completedSteps: { stepId: { $in: ids } }, confirmations: { sectionNumber: section.number }, finalChecks: { sectionNumber: section.number } },
			$set: { lastActivityAt: now, lastActivityBy: op.name },
			$push: { corrections: { _id: generateId(), kind: 'reopen_section', sectionNumber: section.number, summary: `Reopened ${label}`, reason, operator: operatorDoc(op), at: now } }
		}
	);
	if (!r.modifiedCount) return warn(`${label} is not confirmed on ${buildLabel(build)}. Nothing changed.`);
	const reopened = await reopenIfCompleted(build, op, reason);
	await audit('UPDATE', build, op, { operation: 'spu_build_reopen_section', section: label, reason });
	return { kind: 'ok', message: `${label} is open again on ${buildLabel(build)}.${reopened ? ` ${buildLabel(build)} is back in progress.` : ''}` };
}

/**
 * Cancel a build that should not exist (wrong bucket, started by mistake,
 * abandoned). Its bucket is free straight away. `returnParts` puts every
 * deducted part back in stock; leave it off when the parts were used or scrapped.
 */
export async function cancelBuild(input: { buildId: string; reason: string; returnParts: boolean }, op: BuildOperator): Promise<BuildOutcome> {
	const reason = cleanReason(input.reason);
	const build = await SpuBuild.findById(input.buildId).lean() as any;
	if (!build) throw new BuildError('That build no longer exists. Reload the page.');
	if (build.status === 'cancelled') return warn(`${buildLabel(build)} is already cancelled.`);
	if (build.status === 'completed') throw new BuildError(`${buildLabel(build)} is complete, so it can't be cancelled here. Undo a scan first if it is not really finished.`);
	if ((build.scans ?? []).some((s: any) => s.status === 'pending' || s.status === 'undoing')) {
		throw new BuildError(`A scan on ${buildLabel(build)} is still being recorded. Wait a moment, then try again.`);
	}

	const deducted = (build.scans ?? []).filter((s: any) => s.status === 'recorded' && s.deducted);
	const returnParts = Boolean(input.returnParts) && deducted.length > 0;
	const now = new Date();
	// Close it first: that frees the bucket and stops new scans landing on it.
	const closed = await SpuBuild.updateOne(
		{ _id: build._id, status: 'in_progress' },
		{
			$set: {
				status: 'cancelled',
				cancelledAt: now,
				cancelledBy: operatorDoc(op),
				cancelReason: reason,
				partsReturnedOnCancel: deducted.length ? returnParts : null,
				lastActivityAt: now,
				lastActivityBy: op.name
			},
			$push: {
				corrections: {
					_id: generateId(),
					kind: 'cancel_build',
					summary: `Cancelled ${buildLabel(build)} in ${bucketLabel(build)}${deducted.length ? (returnParts ? `, returning ${deducted.length} scanned part${deducted.length === 1 ? '' : 's'} to stock` : `, leaving ${deducted.length} scanned part${deducted.length === 1 ? '' : 's'} deducted`) : ''}`,
					reason,
					operator: operatorDoc(op),
					at: now
				}
			}
		}
	);
	if (!closed.modifiedCount) return warn(`${buildLabel(build)} is no longer in progress. Reload the page.`);
	await setSpuStatus(build, op, 'retired', null, `build_cancelled: ${reason}`);

	let returned = 0;
	const failed: string[] = [];
	if (returnParts) {
		const why = `Build cancelled: ${reason}`;
		for (const scan of deducted) {
			if (!(await claimForUndo(build._id, scan._id))) continue;
			try {
				const ret = await returnToStock(build, scan, op, why);
				await SpuBuild.updateOne({ _id: build._id, 'scans._id': scan._id }, { $set: undoneFields(op, why, ret, new Date()) });
				returned += 1;
			} catch (e) {
				console.error('[spu-build] cancel: could not return', scan._id, e);
				await releaseUndoClaim(build._id, scan._id);
				failed.push(scanLabel(scan));
			}
		}
	}
	await audit('UPDATE', build, op, { operation: 'spu_build_cancel', reason, scannedParts: deducted.length, partsReturned: returned, returnFailed: failed });

	let message = `${buildLabel(build)} cancelled. ${bucketLabel(build)} is free for a new build.`;
	if (returnParts) message += ` ${returned} scanned part${returned === 1 ? '' : 's'} back in stock.`;
	else if (deducted.length) message += ` ${deducted.length} scanned part${deducted.length === 1 ? '' : 's'} left deducted.`;
	if (failed.length) return { kind: 'warn', message: `${message} Could not return ${failed.join(', ')}; open the build and undo ${failed.length === 1 ? 'it' : 'them'}.` };
	return { kind: 'ok', message };
}

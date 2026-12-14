import mongoose, { Schema } from 'mongoose';
import { generateId } from '../utils.js';

// SpuBuild — one SPU being assembled against the SPU Assembly WI, carried in
// its own physical bucket (SPU → SPU Assembly WI → Build SPUs). Several builds
// run at once: the operator scans a bucket to switch between them, and every
// part scanned is deducted against the build whose bucket was scanned last.
//
// Progress is keyed by WI step _id / material _id (see $lib/spu-build/progress),
// so WI edits made mid-build don't lose work. The bucket is a registered
// SpuBucket (QR sticker → "Bucket N"), not a ProductionBucket: those are the
// cartridge line's tubs with their own state machine. A bucket is reusable once its build is
// complete or cancelled — only one IN-PROGRESS build may hold a given bucket.
// Mistakes are corrected, never erased: an undone scan stays on the build with
// its reason, and every correction is appended to `corrections`.
//
// Stock movement is NOT stored here: each deducted scan goes through
// pullMaterialsForStep() → InventoryTransaction + DeviceAssemblyMaterialPull,
// and the scan row keeps both ids.

const operatorSchema = new Schema({
	name: { type: String, required: true },  // who is building, as entered or from their badge
	userId: { type: String, default: null },  // account the work is attributed to
	username: { type: String, default: null },
	badgeCode: { type: String, default: null } // set when they identified by badge
}, { _id: false });

const completedStepSchema = new Schema({
	stepId: { type: String, required: true },
	sectionNumber: { type: Number, default: null },
	stepNumber: { type: Number, default: null },
	how: { type: String, enum: ['scan', 'manual', 'section', 'badge'], required: true }, // 'badge' = the operator's badge scan finished the step; // 'section' = the operator confirmed the whole section (scan/manual: older builds)
	operator: { type: operatorSchema, required: true },
	completedAt: { type: Date, default: Date.now }
}, { _id: false });

const scanSchema = new Schema({
	_id: { type: String, default: () => generateId() },
	// 'pending' = slot claimed, deduction in flight; 'recorded' = done;
	// 'undoing' = stock being returned; 'undone' = reversed (kept as history,
	// no longer fills its slot, so the part can be scanned again).
	status: { type: String, enum: ['pending', 'recorded', 'undoing', 'undone'], default: 'pending' },
	stepId: { type: String, required: true },
	sectionNumber: { type: Number, default: null },
	stepNumber: { type: Number, default: null },
	materialId: { type: String, required: true },
	partDefinitionId: { type: String, default: null },
	partNumber: { type: String, default: null },
	name: { type: String, default: '' },
	quantity: { type: Number, default: 1 },
	unit: { type: String, default: 'ea' },
	deducted: { type: Boolean, default: false },  // false: not in catalog / opted out of deduction
	scannedCode: { type: String, default: null }, // raw value from the scanner
	receivingLotId: { type: String, default: null },
	lotLabel: { type: String, default: null },    // lotNumber / bag barcode shown to people
	// how the part was recorded: its bag's lot label; its own barcode or "Record Without Scan"
	// (both only for a part with no bag lot in BIMS, still deducted); or not in the catalog
	source: { type: String, enum: ['lot', 'part_barcode', 'manual', 'uncatalogued'], default: 'lot' },
	inventoryTransactionId: { type: String, default: null },
	materialPullId: { type: String, default: null },
	previousQuantity: { type: Number, default: null },
	newQuantity: { type: Number, default: null },
	operator: { type: operatorSchema, required: true },
	scannedAt: { type: Date, default: Date.now },
	// Undo: the stock goes back through a new reversing InventoryTransaction
	// (the original is immutable) plus a reversing DeviceAssemblyMaterialPull.
	undoneAt: { type: Date, default: null },
	undoneBy: { type: operatorSchema, default: null },
	undoReason: { type: String, default: null },
	reversalTransactionId: { type: String, default: null },
	reversalPullId: { type: String, default: null },
	returnedQuantity: { type: Number, default: null } // stock count after the return
}, { _id: false });

// The operator's answer to a step's Yes/No question (WI step.branch), one per step.
// No = the procedure section noSectionId becomes part of this build.
const answerSchema = new Schema({
	stepId: { type: String, required: true },
	sectionNumber: { type: Number, default: null },
	stepNumber: { type: Number, default: null },
	question: { type: String, default: '' },
	answer: { type: String, enum: ['yes', 'no'], required: true },
	noSectionId: { type: String, default: null },
	operator: { type: operatorSchema, required: true },
	answeredAt: { type: Date, default: Date.now }
}, { _id: false });

// Every correction made to a build, oldest first: what, why, who.
// A serial number the operator typed for a step's DHR field ("Stepper Motor").
const serialSchema = new Schema({
	stepId: { type: String, required: true },
	sectionNumber: { type: Number, default: null },
	stepNumber: { type: Number, default: null },
	field: { type: String, required: true },         // the dhrFields entry, e.g. "Stage Board"
	serial: { type: String, required: true },
	partNumber: { type: String, default: null },     // material on the step whose name matches the field, if any
	partDefinitionId: { type: String, default: null },
	operator: { type: operatorSchema, required: true },
	recordedAt: { type: Date, default: Date.now }
}, { _id: false });

// A photo of a part taken for a step's DHR field, with what was read off it
// (part-photo-reader). The read is a suggestion only: the serial number of record
// is the `serials` row the operator records after checking it against the part.
const partPhotoSchema = new Schema({
	_id: { type: String, default: () => generateId() },
	stepId: { type: String, required: true },
	sectionNumber: { type: Number, default: null },
	stepNumber: { type: Number, default: null },
	field: { type: String, required: true },         // the dhrFields entry the photo was taken for
	partNumber: { type: String, default: null },
	partDefinitionId: { type: String, default: null },
	url: { type: String, required: true },
	storage: { type: String, enum: ['r2', 'mongo'], default: 'r2' },
	contentType: { type: String, default: null },
	size: { type: Number, default: null },
	// 'read' = markings found; 'unreadable' = photo looked at, nothing legible; 'failed' = reader error (readError)
	status: { type: String, enum: ['read', 'unreadable', 'failed'], required: true },
	serialNumber: { type: String, default: null },
	serialConfidence: { type: String, enum: ['high', 'medium', 'low', null], default: null },
	numbers: { type: [new Schema({ label: { type: String, default: '' }, value: { type: String, required: true } }, { _id: false })], default: [] },
	notes: { type: String, default: '' },
	readError: { type: String, default: null },
	model: { type: String, default: null },
	operator: { type: operatorSchema, required: true },
	uploadedAt: { type: Date, default: Date.now }
}, { _id: false });

// A section confirmed complete: the builder (confirmedBy) plus a second operator's badge (verifiedBy).
const confirmationSchema = new Schema({
	sectionNumber: { type: Number, required: true },
	confirmedBy: { type: operatorSchema, required: true },
	verifiedBy: { type: operatorSchema, required: true },
	at: { type: Date, default: Date.now }
}, { _id: false });

// The check of an earlier sub-assembly made before the final sub-assembly is confirmed.
const finalCheckSchema = new Schema({
	sectionNumber: { type: Number, required: true },
	checkedBy: { type: operatorSchema, required: true },
	at: { type: Date, default: Date.now }
}, { _id: false });

const correctionSchema = new Schema({
	_id: { type: String, default: () => generateId() },
	kind: { type: String, enum: ['undo_scan', 'reopen_step', 'reopen_section', 'reopen_build', 'cancel_build', 'change_answer', 'change_serial'], required: true },
	scanId: { type: String, default: null },
	stepId: { type: String, default: null },
	sectionNumber: { type: Number, default: null },
	stepNumber: { type: Number, default: null },
	summary: { type: String, required: true },
	reason: { type: String, required: true },
	operator: { type: operatorSchema, required: true },
	at: { type: Date, default: Date.now }
}, { _id: false });

const spuBuildSchema = new Schema({
	_id: { type: String, default: () => generateId() },
	buildNumber: { type: Number, required: true },  // "SPU 7" on the board
	bucketCode: { type: String, required: true },   // the bucket's QR code (SpuBucket.qrCode)
	bucketId: { type: String, default: null },      // SpuBucket._id
	bucketNumber: { type: Number, default: null },  // "Bucket 2", copied from the SpuBucket at start
	// 'cancelled' frees the bucket; a completed build reopens to in_progress when a step is undone.
	status: { type: String, enum: ['in_progress', 'completed', 'cancelled'], default: 'in_progress' },
	wiId: { type: String, default: null },
	wiDocumentNumber: { type: String, default: null },
	wiVersionAtStart: { type: Number, default: null },
	startedBy: { type: operatorSchema, required: true },
	startedAt: { type: Date, default: Date.now },
	lastActivityAt: { type: Date, default: null },
	lastActivityBy: { type: String, default: null },
	completedAt: { type: Date, default: null },
	cancelledAt: { type: Date, default: null },
	cancelledBy: { type: operatorSchema, default: null },
	cancelReason: { type: String, default: null },
	partsReturnedOnCancel: { type: Boolean, default: null },
	completedSteps: { type: [completedStepSchema], default: [] },
	scans: { type: [scanSchema], default: [] },
	answers: { type: [answerSchema], default: [] },
	serials: { type: [serialSchema], default: [] },
	partPhotos: { type: [partPhotoSchema], default: [] },
	confirmations: { type: [confirmationSchema], default: [] },
	finalChecks: { type: [finalCheckSchema], default: [] },
	corrections: { type: [correctionSchema], default: [] },
	spuId: { type: String, default: null },         // the Spu record created when the build started
	udi: { type: String, default: null }            // that SPU's UDI (BT-M01-0000-0260) — the build's name
}, { timestamps: true });

spuBuildSchema.index({ buildNumber: 1 }, { unique: true });
spuBuildSchema.index({ bucketCode: 1 }, { unique: true, partialFilterExpression: { status: 'in_progress' } });
spuBuildSchema.index({ status: 1, completedAt: -1 });
spuBuildSchema.index({ udi: 1 }, { sparse: true });
spuBuildSchema.index({ status: 1, cancelledAt: -1 });

export const SpuBuild =
	mongoose.models.SpuBuild ||
	mongoose.model('SpuBuild', spuBuildSchema, 'spu_builds');

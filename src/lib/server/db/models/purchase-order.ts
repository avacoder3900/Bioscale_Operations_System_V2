import mongoose, { Schema } from 'mongoose';
import { generateId } from '../utils.js';

/**
 * A purchase order as received (ROG spec §5.2, §5.3). BIMS does not create POs;
 * this record is built from the paperwork during a receiving session.
 *
 * One line produces one lot (rule R1). The lot is a `receiving_lots` document and
 * `lines[].lotId` holds its `_id`.
 */
const userRef = { type: { _id: String, username: String }, _id: false };

// One signature on a critical line: who, when, what they decided.
const signatureSchema = new Schema({
	by: userRef, at: Date,
	decision: { type: String, enum: ['approved', 'rejected'] },
	reason: String, // required on a rejection
	via: { type: String, enum: ['login', 'badge'] }
}, { _id: false });

// A critical part is signed twice before its quantity counts as confirmed:
// first the operator, then a manager (an admin). Either may reject.
const signoffSchema = new Schema({
	qtyReceived: Number,
	specFileIds: { type: [String], default: undefined }, // the spec files on screen at the operator's sign-off
	operator: signatureSchema,
	manager: signatureSchema
}, { _id: false });

const poLineSchema = new Schema({
	lineNo: { type: Number, required: true },
	supplierPartNumber: String, // as printed on the paperwork
	buyerPartNumber: String, // our own part number, when the paperwork prints one
	// Things a person should check on this line: an unclear reading, a printed
	// part number BIMS does not have, an ambiguous match. Cleared as they are dealt with.
	reviewFlags: { type: [String], default: undefined },
	// The reader's own words on why it could not read part of this line. Kept
	// after the flags are cleared: it is the record of what the paper looked like.
	readNote: String,
	description: String,
	partId: String, // PartDefinition._id, empty until the line is matched
	partNumber: String,
	partName: String,
	qtyOrdered: { type: Number, default: 0 },
	uom: { type: String, default: 'ea' },
	unitsPerPack: { type: Number, default: 1 }, // inventory units in one `uom`
	qtyReceived: Number,
	lotId: String, // ReceivingLot._id, set when the lot is issued
	status: { type: String, enum: ['expected', 'confirmed', 'lot_issued', 'rejected'], default: 'expected' },
	confirmedAt: Date,
	confirmedBy: userRef,
	signoff: signoffSchema // critical parts only
}, { _id: false });

const poDocumentSchema = new Schema({
	_id: { type: String, default: () => generateId() },
	kind: { type: String, enum: ['po', 'packing_slip', 'coc', 'other'], default: 'other' },
	lineNo: Number, // set when the document belongs to one line
	r2Key: String,
	fileUrl: String,
	fileName: String,
	uploadedAt: { type: Date, default: Date.now },
	uploadedBy: userRef
});

export const purchaseOrderSchema = new Schema({
	_id: { type: String, default: () => generateId() },
	poNumber: { type: String, required: true },
	supplierId: String,
	supplierName: String,
	poBarcode: String, // sticker on the paperwork (rule R4)
	documents: { type: [poDocumentSchema], default: [] },
	extractedRaw: Schema.Types.Mixed, // raw extraction output, kept for traceability
	// One entry per time the paperwork was read by the model: who, when, how long it took.
	documentReads: {
		type: [{
			_id: false,
			readAt: Date,
			readBy: userRef,
			durationMs: Number, // the model call alone
			model: String,
			pages: Number,
			lines: Number,
			flagged: Number,
			rotated: Number, // degrees the photo was turned to be upright before the final read
			guessed: Number, // lines whose part is the reader's best guess
			note: String, // the reader's note on the document as a whole
			// Why the reader could not fully read a line, one entry per affected line.
			// lineNo is empty for a printed line that was left off the PO.
			issues: {
				type: [{ _id: false, lineNo: Number, position: Number, fields: [String], reason: String, outcome: String }],
				default: undefined
			}
		}],
		default: undefined
	},
	lines: { type: [poLineSchema], default: [] },
	// Changes asked for after the PO's session closed. Anyone receiving can ask,
	// with a reason; nothing changes until an admin approves. Never deleted.
	corrections: {
		type: [{
			_id: { type: String, default: () => generateId() },
			target: { type: String, enum: ['po', 'line'] },
			lineNo: Number,
			changes: Schema.Types.Mixed, // field -> new value
			before: Schema.Types.Mixed, // field -> value when it was asked for
			reason: String,
			status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
			requestedAt: Date,
			requestedBy: userRef,
			decidedAt: Date,
			decidedBy: userRef,
			decidedVia: String,
			decisionReason: String
		}],
		default: undefined
	},
	rogSessionIds: { type: [String], default: [] },
	status: { type: String, enum: ['open', 'received_partial', 'received_complete'], default: 'open' },
	createdBy: userRef,
	updatedBy: userRef
}, { timestamps: true });

purchaseOrderSchema.index({ poBarcode: 1 }, { unique: true, sparse: true });
purchaseOrderSchema.index({ poNumber: 1 });
purchaseOrderSchema.index({ rogSessionIds: 1 });
purchaseOrderSchema.index({ supplierId: 1, createdAt: -1 });

export const PurchaseOrder = mongoose.models.PurchaseOrder
	|| mongoose.model('PurchaseOrder', purchaseOrderSchema, 'purchase_orders');

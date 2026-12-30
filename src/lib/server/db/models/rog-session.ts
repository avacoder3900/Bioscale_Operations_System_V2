import mongoose, { Schema } from 'mongoose';
import { generateId } from '../utils.js';

/**
 * One receiving pass (ROG spec §5.1). Holds one or more purchase orders from any
 * number of suppliers. The POs and lots of a session are not listed here: a PO
 * carries `rogSessionIds` and a lot carries `rogSessionId`, so both are read by
 * query and cannot drift from this record.
 */
const userRef = { type: { _id: String, username: String }, _id: false };

export const rogSessionSchema = new Schema({
	_id: { type: String, default: () => generateId() },
	sessionNumber: { type: String, required: true }, // ROG-YYYY-NNNN
	status: { type: String, enum: ['open', 'closed', 'voided'], default: 'open' },
	openedAt: { type: Date, default: Date.now },
	openedBy: userRef,
	closedAt: Date,
	closedBy: userRef,
	notes: String,
	// A closed session is edited only through a correction with a reason (spec §9).
	corrections: {
		type: [{
			_id: false,
			field: String,
			oldValue: Schema.Types.Mixed,
			newValue: Schema.Types.Mixed,
			reason: String,
			correctedBy: userRef,
			correctedAt: Date
		}],
		default: undefined
	},
	updatedBy: userRef
}, { timestamps: true });

rogSessionSchema.index({ sessionNumber: 1 }, { unique: true });
rogSessionSchema.index({ status: 1, openedAt: -1 });

export const RogSession = mongoose.models.RogSession
	|| mongoose.model('RogSession', rogSessionSchema, 'rog_sessions');

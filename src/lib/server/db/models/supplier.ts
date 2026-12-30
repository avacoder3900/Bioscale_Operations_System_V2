import mongoose, { Schema } from 'mongoose';
import { generateId } from '../utils.js';

/**
 * A supplier and what receiving has learned about its part numbers (ROG spec §5.5).
 * `partNumberMap` grows each time a receiver confirms which BIMS part a supplier
 * part number is, so the next receipt matches without help.
 */
export const supplierSchema = new Schema({
	_id: { type: String, default: () => generateId() },
	name: { type: String, required: true },
	nameKey: { type: String, required: true }, // lower-case, single-spaced name
	aliases: { type: [String], default: [] },
	partNumberMap: {
		type: [{
			_id: false,
			supplierPartNumber: String,
			partId: String,
			partNumber: String,
			confirmedAt: Date,
			confirmedBy: String
		}],
		default: []
	},
	approved: { type: Boolean, default: false }, // for later supplier controls
	createdBy: String
}, { timestamps: true });

supplierSchema.index({ nameKey: 1 }, { unique: true });

export const Supplier = mongoose.models.Supplier
	|| mongoose.model('Supplier', supplierSchema, 'suppliers');

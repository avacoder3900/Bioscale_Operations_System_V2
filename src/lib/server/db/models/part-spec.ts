import mongoose, { Schema } from 'mongoose';
import { generateId } from '../utils.js';

/**
 * The spec or drawing a critical part is checked against at receiving.
 * One record per part; `_id` is the PartDefinition `_id`, so there is nothing
 * to index. Kept apart from `part_definitions` so receiving never writes to the
 * parts list. Files are never removed, only added: a sign-off records which
 * files were on screen when it was given.
 */
const userRef = { type: { _id: String, username: String }, _id: false };

export const partSpecSchema = new Schema({
	_id: { type: String },
	partNumber: String,
	files: {
		type: [{
			_id: { type: String, default: () => generateId() },
			r2Key: String,
			fileUrl: String,
			fileName: String,
			uploadedAt: { type: Date, default: Date.now },
			uploadedBy: userRef
		}],
		default: []
	}
}, { timestamps: true });

export const PartSpec = mongoose.models.PartSpec
	|| mongoose.model('PartSpec', partSpecSchema, 'part_specs');

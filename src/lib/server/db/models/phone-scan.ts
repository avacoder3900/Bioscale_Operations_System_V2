import mongoose, { Schema } from 'mongoose';
import { generateId } from '../utils.js';

/**
 * Phone Scanner relay: the phone app (/app/scan) reads a barcode with its camera
 * and the computer the same person is logged in on types it into the scan box
 * that has the cursor. These rows are messages in transit, not records: each is
 * claimed by one computer tab and expires on its own. What a scan does is
 * recorded, and audited, by the page that receives it.
 */
const phoneScanEventSchema = new Schema({
	_id: { type: String, default: () => generateId() },
	userId: { type: String, required: true },
	// code: a barcode to type. refresh: the phone changed the open page's data, reload it.
	// photo: the phone is sending paperwork to the open page (note 'start' or 'end'; code carries the result).
	kind: { type: String, enum: ['code', 'refresh', 'photo'], default: 'code' },
	code: String,
	note: String,
	claimedBy: String, // computer tab id
	claimedAt: Date,
	createdAt: { type: Date, default: Date.now }
});
phoneScanEventSchema.index({ userId: 1, claimedBy: 1, createdAt: 1 });
phoneScanEventSchema.index({ createdAt: 1 }, { expireAfterSeconds: 600 });

/** Where the person's computer is listening, one row per user, refreshed by each poll. */
const phoneScanListenerSchema = new Schema({
	_id: String, // user id
	tabId: String,
	path: String,
	title: String,
	field: String,
	seenAt: { type: Date, default: Date.now }
});
phoneScanListenerSchema.index({ seenAt: 1 }, { expireAfterSeconds: 3600 });

export const PhoneScanEvent = mongoose.models.PhoneScanEvent
	|| mongoose.model('PhoneScanEvent', phoneScanEventSchema, 'phone_scan_events');
export const PhoneScanListener = mongoose.models.PhoneScanListener
	|| mongoose.model('PhoneScanListener', phoneScanListenerSchema, 'phone_scan_listeners');

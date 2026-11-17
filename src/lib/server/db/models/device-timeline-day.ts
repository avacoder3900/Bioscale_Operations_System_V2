import mongoose, { Schema } from 'mongoose';
import { generateId } from '../utils.js';

/**
 * DeviceTimelineDay — the unified stream for one monitored device for one day, saved.
 *
 * device_logs keeps a year, device_events and webhook_logs keep 30 days, and the timeline on
 * the diagnostics page is rebuilt from them on every load — so after a month two thirds of the
 * picture was gone and nothing could rebuild it. This is the merged, time-ordered result
 * (firmware lines, cloud events, webhook rows, crash records) written once by the nightly
 * monitor job. Persistent: no TTL. It is the record later analysis reads.
 *
 * One document per (deviceId, dayKey); re-running a day replaces it. `entries` are oldest
 * first. A firmware line uploaded late (an error log that only went out at the next boot)
 * lands in the day it was RECEIVED, carrying its true time, which can be before windowFrom.
 */
const deviceTimelineDaySchema = new Schema({
	_id: { type: String, default: () => generateId() },

	deviceId: { type: String, required: true },
	spuId: String,
	udi: String,
	role: String, // suspect | control at the time of the snapshot

	dayKey: { type: String, required: true }, // YYYY-MM-DD (UTC) of windowTo
	windowFrom: Date, // received-at window this document covers
	windowTo: Date,

	entries: [{
		_id: false,
		t: Date, // wall-clock time of the entry
		src: String, // fw | ev | hook | crash
		text: String, // one readable line
		approx: Boolean, // fw only: time is a best guess (see log-anchor.ts rule 4)
		d: Schema.Types.Mixed // structured fields for the source (kept small)
	}],

	counts: Schema.Types.Mixed, // { fw, ev, hook, crash, uploads, approx }
	truncated: { type: Boolean, default: false }, // entries were capped
	firmwareVersions: [Number],
	mergeVersion: Number, // bump when the merge rules change, so old days can be told apart
	reviewId: String, // the daily_review row made from the same window, when there is one
	builtAt: Date
}, { timestamps: false, collection: 'device_timeline_days' });

deviceTimelineDaySchema.index({ deviceId: 1, dayKey: 1 }, { unique: true });
deviceTimelineDaySchema.index({ udi: 1, dayKey: -1 });
deviceTimelineDaySchema.index({ dayKey: -1 });

export const DeviceTimelineDay = mongoose.models.DeviceTimelineDay || mongoose.model('DeviceTimelineDay', deviceTimelineDaySchema, 'device_timeline_days');

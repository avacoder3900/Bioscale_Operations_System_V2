import mongoose, { Schema } from 'mongoose';
import { generateId } from '../utils.js';

/**
 * The measurement microphone used for Sonic Fingerprint recordings and its
 * calibration file (2026-12-15: one microphone, the Dayton iMM-6C CMM37247).
 *
 * The calibration file is kept verbatim (rawText + sha256) next to its parsed
 * curve. `points` are the file's [Hz, dB] rows: the microphone's deviation from
 * flat, so the analysis applies the opposite gain. Every recording made from
 * `inServiceFrom` on is analyzed with the default microphone's curve, and the
 * analysis stores which microphone and which calibration (sha256) it used.
 */
const sonicMicrophoneSchema = new Schema({
	_id: { type: String, default: () => generateId() },
	brand: { type: String, required: true },
	model: { type: String, required: true },
	serial: { type: String, required: true },
	isDefault: { type: Boolean, default: false },
	inServiceFrom: { type: Date, required: true },
	calibration: {
		fileName: { type: String, required: true },
		rawText: { type: String, required: true },
		sha256: { type: String, required: true },
		refHz: { type: Number, default: null },
		sensitivityDb: { type: Number, default: null },
		points: { type: [[Number]], default: [] },
		uploadedBy: { _id: String, username: String },
		uploadedAt: { type: Date, default: () => new Date() }
	},
	createdBy: { _id: String, username: String },
	createdAt: { type: Date, default: () => new Date() }
});

export const SonicMicrophone =
	mongoose.models.SonicMicrophone || mongoose.model('SonicMicrophone', sonicMicrophoneSchema, 'sonic_microphones');

import mongoose, { Schema } from 'mongoose';
import { generateId } from '../utils.js';

/**
 * Metrology tool (2026-11-17): a 2-axis measuring rig built from two SPU boards on the
 * metrology firmware (SPU firmware v109 + METROLOGY section). The X board sits on the tool's
 * PCB and is the BLE master; the Y board is the follower. BIMS talks only to the X board's
 * "metro" function / "metro_status" variable once the link is up.
 *
 * Calibration lives here, not in firmware: BIMS converts real micrometres to firmware
 * micrometres with `scale` (firmware_um = real_um / scale) and pushes travel/speed on connect.
 */
const deviceRef = new Schema(
	{
		deviceId: { type: String, default: '' },
		/** SPU this board belongs to, when picked from the SPU list. */
		spuId: { type: String, default: null },
		label: { type: String, default: '' }
	},
	{ _id: false }
);

const axisCalibration = new Schema(
	{
		/** real um per firmware um. 1 = the firmware's nominal 50 um/step is exact. */
		scale: { type: Number, default: 1 },
		/** Soft travel limit, real um. */
		travelMaxUm: { type: Number, default: 45000 },
		/** When the scale was last measured, and how. */
		scaleCalibratedAt: { type: Date, default: null },
		scaleNote: { type: String, default: '' }
	},
	{ _id: false }
);

const operatorRef = new Schema({ _id: { type: String }, username: { type: String } }, { _id: false });

const metrologyToolSchema = new Schema(
	{
		_id: { type: String, default: () => generateId() },
		name: { type: String, required: true },
		xDevice: { type: deviceRef, default: () => ({}) },
		yDevice: { type: deviceRef, default: () => ({}) },
		calibration: {
			x: { type: axisCalibration, default: () => ({}) },
			y: { type: axisCalibration, default: () => ({}) },
			/** Step delay, us, for both axes (firmware floor 200). */
			stepDelayUs: { type: Number, default: 1200 },
			/** Default pause after a move before a point is measured. */
			settleMs: { type: Number, default: 300 }
		},
		/**
		 * Laser distance sensor read by a Pi (scripts/metrology-laser-agent.py). The sensor reports
		 * 4-20 mA; mmAt4mA / mmAt20mA are the distances at the two ends of that span, so
		 * mm = mmAt4mA + (mA - 4) / 16 * (mmAt20mA - mmAt4mA). zeroMm is subtracted afterwards.
		 * Both null = not calibrated, readings stay in mA.
		 */
		laser: {
			mmAt4mA: { type: Number, default: null },
			mmAt20mA: { type: Number, default: null },
			zeroMm: { type: Number, default: 0 },
			/** Samples the Pi averages into one reading. */
			samples: { type: Number, default: 20 }
		},
		/** Last reading the Pi posted. Overwritten in place; runs copy what they use. */
		laserLatest: { type: Schema.Types.Mixed, default: null },
		/** The Pi posts fast while now < laserArmedUntil (a test page is open), slowly otherwise. */
		laserArmedUntil: { type: Date, default: null },
		notes: { type: String, default: '' },
		active: { type: Boolean, default: true },
		createdBy: { type: operatorRef, default: null }
	},
	{ timestamps: true, minimize: false, collection: 'metrology_tools' }
);

export const MetrologyTool =
	mongoose.models.MetrologyTool || mongoose.model('MetrologyTool', metrologyToolSchema, 'metrology_tools');

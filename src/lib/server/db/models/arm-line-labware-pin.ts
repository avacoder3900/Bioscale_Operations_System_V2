import mongoose, { Schema } from 'mongoose';
import { generateId } from '../utils.js';

/**
 * ARM-LINE-PIN (2026-12-08, Alejandro): a robot's own frozen copy of a rack definition for the
 * robot arm workflow. While a robot has a pin for a load name, everything on its arm line uses the
 * pin's geometry instead of the shared labware_definitions row: Step Program runs, the Python
 * arm-stage protocol (its upload and the run-start freshness check), and the arm Studio's rack tabs
 * and jogs. Editing the shared definition then moves normal fills and other robots, never this
 * robot's arm line. Only that robot's arm-line offsets (arm_line_labware_offsets) move it.
 *
 * The pin keeps the shared row's identity (namespace / loadName / version), so offsets keyed on the
 * definition URI still bind. Written by scripts/pin-arm-line-labware.ts; there is no page that
 * re-copies the shared definition over a pin.
 */
const operatorRef = new Schema({ _id: { type: String, default: null }, username: { type: String } }, { _id: false });

const armLineLabwarePinSchema = new Schema({
	_id: { type: String, default: () => generateId() },
	robotId: { type: String, required: true },
	loadName: { type: String, required: true },
	namespace: { type: String, required: true },
	version: { type: Number, required: true },
	/** The whole labware JSON, as the shared row held it when pinned. */
	definition: { type: Schema.Types.Mixed, required: true },
	/** labware_definitions._id it was copied from. */
	sourceDefinitionId: { type: String, default: null },
	pinnedAt: { type: Date, default: Date.now },
	pinnedBy: { type: operatorRef },
	note: { type: String, default: null }
});

armLineLabwarePinSchema.index({ robotId: 1, loadName: 1 }, { unique: true });

export const ArmLineLabwarePin =
	mongoose.models.ArmLineLabwarePin || mongoose.model('ArmLineLabwarePin', armLineLabwarePinSchema, 'arm_line_labware_pins');

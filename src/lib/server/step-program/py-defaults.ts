/**
 * The run-time parameters protocols/Wax_Filling_GEN7_ArmStage.py declares that
 * the Step Program inputs are resolved through (STEP-PROGRAM-1 §5), with the
 * .py's own defaults and bounds, copied from its add_parameters() (2026-12-04).
 *
 * The protocol mode resolves these through calibrationRtpValues /
 * rackOffsetRtpValues against the schema of the protocol uploaded to the robot.
 * The step mode has no uploaded protocol, so it hands the same helpers this
 * schema: the values come out exactly as they would for the stage .py.
 * Change it together with the .py.
 */
export interface PyParamDef {
	variableName: string;
	type?: 'int' | 'float' | 'bool' | 'str';
	default?: number | boolean;
	min?: number;
	max?: number;
}

export const STAGE_PY_SCHEMA: PyParamDef[] = [
	{ variableName: 'arm_cart_x', type: 'float' },
	{ variableName: 'arm_cart_y', type: 'float' },
	{ variableName: 'arm_cart_z', type: 'float' },
	{ variableName: 'bims_native', type: 'bool', default: false },
	{ variableName: 'use_tip_calibration', type: 'bool', default: true },
	{ variableName: 'max_tip_adjust', type: 'float', default: 4.0, min: 0.3, max: 12.0 },
	{ variableName: 'min_tip_clearance', type: 'float', default: 1.5, min: 0.3, max: 5.0 },
	{ variableName: 'aspirate_remainder', type: 'float', default: 11.5, min: 0.0, max: 18.0 },
	{ variableName: 'dispense_depth', type: 'float', default: -1.0, min: -2.0, max: 2.5 },
	{ variableName: 'offset_x', type: 'float', default: 0, min: -50, max: 50 },
	{ variableName: 'offset_y', type: 'float', default: 0, min: -50, max: 50 },
	{ variableName: 'offset_z', type: 'float', default: 0, min: -50, max: 50 },
	{ variableName: 'cal_x', type: 'float', default: 125.181, min: 0, max: 400 },
	{ variableName: 'cal_y', type: 'float', default: 173.247, min: 0, max: 400 },
	{ variableName: 'z_cal', type: 'float', default: 34.491, min: 0, max: 200 },
	{ variableName: 'tiprack_offset_x', type: 'float', default: 0, min: -10, max: 10 },
	{ variableName: 'tiprack_offset_y', type: 'float', default: 0, min: -10, max: 10 },
	{ variableName: 'tiprack_offset_z', type: 'float', default: 0, min: -10, max: 10 },
	{ variableName: 'tuberack_offset_x', type: 'float', default: 0, min: -10, max: 10 },
	{ variableName: 'tuberack_offset_y', type: 'float', default: 0, min: -10, max: 10 },
	{ variableName: 'tuberack_offset_z', type: 'float', default: 0, min: -10, max: 10 },
	{ variableName: 'bims_next_tip_index', type: 'int', default: -1, min: -1, max: 95 },
	{ variableName: 'bims_tip_exact', type: 'bool', default: false },
	{ variableName: 'tiprack_refilled', type: 'bool', default: false }
];

export const STAGE_PY_DECLARED: ReadonlySet<string> = new Set(STAGE_PY_SCHEMA.map((p) => p.variableName));

/** The .py's default for one parameter (a number), from the table above. */
export function pyDefault(name: string): number {
	const d = STAGE_PY_SCHEMA.find((p) => p.variableName === name)?.default;
	if (typeof d !== 'number') throw new Error(`py-defaults: ${name} has no numeric default`);
	return d;
}

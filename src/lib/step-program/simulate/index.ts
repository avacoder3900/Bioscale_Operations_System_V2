/**
 * Step Program simulator (STEP-PROGRAM-1 §12): expands a program, for one
 * scenario, into the exact OT-2 robot commands and arm Pi calls the runner
 * will send, in order, per track. The cross-language contract: the Python
 * runner's tests replay the vectors in ../__vectors__ and must send the same.
 */
import type { StepProgram } from '../types';

export interface SimScenario {
	/** Per cart (1-based): what checkCart answers. */
	decisions: Record<number, 'fill' | 'skip'>;
	/** Per cart: what scanBarcode reads. */
	barcodes?: Record<number, string>;
	/** The calibrator baseline read ('C'): x:y. */
	baseline: { x: number; y: number };
	/** Per probe, in order: after how many 0.1 mm steps the X / Y limit switch answers (null = never → not reached). */
	probes: { xSteps: number | null; ySteps: number | null }[];
	/** The robot tracker's next tip index on the robot before the run. */
	trackerTipIndex: number;
}

/** One robot command as the runner sends it: POST /maintenance_runs/{id}/commands {data:{commandType, params, intent:'setup'}}. */
export interface SimRobotCommand {
	commandType: string;
	params: Record<string, unknown>;
	/** The program step it came from. */
	stepId: string;
}

export interface SimArmCall {
	method: 'GET' | 'POST';
	path: string;
	body?: unknown;
	stepId: string;
}

export interface SimResult {
	ot2: SimRobotCommand[];
	arm: SimArmCall[];
	/** Interleaved timeline of signals and step boundaries (for BIMS's preview). */
	timeline: { track: 'ot2' | 'arm'; stepId: string; type: string; startS: number; endS: number }[];
	finalVars: Record<string, unknown>;
	error: string | null;
}

export function simulate(_program: StepProgram, _scenario: SimScenario): SimResult {
	throw new Error('simulate: not implemented');
}

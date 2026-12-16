/**
 * Sonic motion analysis (2026-12-16 overhaul): the shared shape the server writes to
 * results[0].processedData.motion and the pages and the BIMS MCP read.
 *
 * It replaces the anomaly detector, the landmark step placement and the manual window.
 * What 72 overnight recordings showed (9 SPUs x 8 runs, 2026-12-09):
 *   - loudness and tone colour depend on where the SPU sits, so they are reported, never judged;
 *   - when the motor moves and stops repeats to about 0.1 s, so the steps are placed from
 *     the motion itself;
 *   - the hum while the motor holds still (multiples of 150 Hz) repeats per SPU, so it is kept as data.
 * Nothing here is a verdict on the SPU. Problems describe the recording only.
 */

export const MOTION_VERSION = 1;

/** A stretch where the motor is moving (recording seconds). levelDb: median motion level above the room. */
export interface MotionSegment {
	t0: number;
	t1: number;
	levelDb: number;
}

/** Broadband room noise (an appliance, a fan) heard while the SPU was not moving. */
export interface HissSpan {
	t0: number;
	t1: number;
	riseDb: number;
}

/** Facts about the RECORDING (never the SPU). Shown as short messages. */
export type RecordingProblem = 'No Motion Found' | 'Clipping' | 'Motion Barely Above Room' | 'Room Hiss' | 'Steps Not Matched';

export interface RecordingCheck {
	peakDbfs: number;
	/** Samples at or above 99.9 % of full scale. */
	clippedSamples: number;
	/** Motion-band level with nothing moving (dB, relative scale). */
	roomDb: number;
	/** Median motion-band level while moving (same scale). */
	motionDb: number;
	motionOverRoomDb: number;
	hiss: HissSpan[];
	problems: RecordingProblem[];
}

/**
 * One group of BCODE steps that sounds as one stretch of motion: steps with no Delay
 * between them, or one move of a REPEAT. Waits separate groups, which is what makes them
 * easy to find.
 */
export interface MotionGroup {
	id: number;
	/** BCODE step indexes (1-based) in this group. */
	steps: number[];
	/** e.g. "Steps 2–5", "Step 7 · 3 Of 12". */
	label: string;
	/** Recording seconds; null when this group was not found in the recording. */
	t0: number | null;
	t1: number | null;
	durationS: number | null;
	/** Expected length from the BCODE with the measured motor timing. */
	expectedS: number;
	/** Quiet time since the previous group ended (null for the first, or when not found). */
	gapBeforeS: number | null;
	expectedGapS: number;
	matched: boolean;
	/** Why an unmatched group could not be heard: outside the recording, or under room hiss. Null when it
	 *  should have been heard (or was). Groups with a reason do not count in `matched.of`. */
	unheard?: 'Before Recording' | 'After Recording' | 'Room Hiss' | null;
}

/** A BCODE step placed in the recording. measured: both edges sit on detected motion edges; otherwise estimated inside its group. */
export interface MotionStep {
	index: number;
	kind: string;
	label: string;
	short: string;
	t0: number;
	t1: number;
	measured: boolean;
}

/** The hum while the motor holds still between two groups. Harmonics are 150, 300 … 1500 Hz. */
export interface HoldHum {
	t0: number;
	t1: number;
	/** Sum of the harmonics, dB (relative scale). */
	levelDb: number;
	/** levelDb minus this recording's mean over all holds: the per-SPU pattern. */
	relDb: number;
	harmonicsDb: number[];
}

export interface MotionAnalysis {
	version: number;
	at: string;
	check: RecordingCheck;
	/** First to last detected motion of the SONIC test. */
	window: { startS: number; endS: number } | null;
	segments: MotionSegment[];
	groups: MotionGroup[];
	steps: MotionStep[];
	holdHum: HoldHum[];
	matched: { groups: number; of: number };
}

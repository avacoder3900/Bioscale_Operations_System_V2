/**
 * What the floor mirrors from Atlas (LOCAL-FIRST-1-C, "Down: The Mirror").
 *
 * The list is what the floor's own answers read, traced through the step
 * runner routes (assignment, control, check-cart, heartbeat, events) and their
 * helpers in step-program/runner.ts, cart-effects.ts and reagent-effects.ts:
 *
 *   step_program_runs   assignment (a queued run), control (run.control), check-cart
 *                       (run, carts, cartOutcomes), heartbeat (run.control), events (control)
 *   cartridge_records   check-cart: cartScanProblem / attachCart read the cart's status
 *   bucket_cycles       check-cart: attachCart refuses a cart on an open pass past backing
 *
 * Left out, with why:
 *   step_programs, arm_wax_fill_settings, arm_wax_fill_calibrations, tip_calibrator_fixtures,
 *   labware_definitions, arm_line_labware_offsets, robot_labware_offsets, robot_arm_move_sets:
 *     read by compile and Start, which stay in the cloud until Phase 3. A run carries its
 *     own program text, so no runner route reads them.
 *   production_buckets: read only for a skip's wording (a bucket label scanned as a cart);
 *     the floor sends every skip it cannot word exactly to the cloud instead.
 *   step_program_runners: the heartbeat writes it, no runner route reads it. The floor keeps
 *     its own heartbeats in floor_runner_heartbeats and forwards a summary.
 *   Everything the cloud writes on these routes (robot_arm_moves, wax_filling_runs,
 *     reagent_batch_records, audit_log, the arm motion lease, opentrons_robots) stays in
 *     the cloud: Phase 2 forwards to the cloud's own routes, which apply them.
 */
import { ACTIVE_STATUSES } from '$lib/server/step-program/common';
import type { Doc } from './db';

export interface MirrorSpec {
	/** The collection name, the same on Atlas and on the floor. */
	name: string;
	/** Which source documents belong in the copy (a filtered copy). */
	query: Doc;
	/** The same test in code, for change events. */
	matches(doc: Doc): boolean;
	/** Fields left out of the copy (large and unread). */
	exclude?: string[];
	/** Stages that drop change events the copy can never need. */
	streamFilter?: Doc[];
}

const ACTIVE = ACTIVE_STATUSES as readonly string[];

/** Events a filtered copy may need: a document in the filter, a status change (it may leave), anything not an insert or update. */
function statusStream(field: string, value: string): Doc[] {
	return [
		{
			$match: {
				$or: [{ [`fullDocument.${field}`]: value }, { [`updateDescription.updatedFields.${field}`]: { $exists: true } }, { operationType: { $nin: ['insert', 'update'] } }]
			}
		}
	];
}

export const MIRROR_SPECS: MirrorSpec[] = [
	{
		name: 'step_program_runs',
		query: { status: { $in: [...ACTIVE] } },
		matches: (d) => ACTIVE.includes(String(d.status)),
		// The program text (about 330 KB a run) is read only by the hand-out, which the cloud makes.
		exclude: ['programJson']
	},
	{
		name: 'cartridge_records',
		query: { status: 'backing' },
		matches: (d) => d.status === 'backing',
		streamFilter: statusStream('status', 'backing')
	},
	{
		name: 'bucket_cycles',
		query: { status: 'open' },
		matches: (d) => d.status === 'open',
		streamFilter: statusStream('status', 'open')
	}
];

export const MIRROR_NAMES = MIRROR_SPECS.map((s) => s.name);

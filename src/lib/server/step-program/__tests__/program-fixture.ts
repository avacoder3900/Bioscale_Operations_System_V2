/** A small hand-written StepProgram for the server tests (not a compiler output). */
import { STEP_PROGRAM_SCHEMA, type StepProgram } from '$lib/step-program/types';

export function tinyProgram(): StepProgram {
	return {
		schema: STEP_PROGRAM_SCHEMA,
		meta: { name: 'Tiny', kind: 'arm-wax-line', fluid: 'wax', carts: 2, compiledAt: '2026-12-04T00:00:00.000Z', compiledBy: 'tester', compilerVersion: 'test', inputs: {} },
		robot: { id: 'robot-b14', name: 'OT-2 B14', slot: 'b14' },
		setup: {
			pipette: { name: 'p20_single_gen2', mount: 'left' },
			labware: [
				{ role: 'tiprack', slot: '11', loadName: 'cosmasanddamian_96_tiprack_20ul', definition: {}, offset: { x: 0, y: 0, z: 0 } },
				{ role: 'tuberack', slot: '10', loadName: 'cosmas_and_damian_drybath_tuberack', definition: {}, offset: { x: 0, y: 0, z: 0 } }
			],
			maxPerAspiration: 20,
			tipCapacity: 21,
			firstTipIndex: 5,
			tipIndexExact: false,
			tiprackRefilled: false,
			tipsInRack: 96,
			sourceVolume: 200,
			tubeModel: { well: 'A3', rimZ: 60, bottomZ: 20, table: [[0, 0], [2000, 38]], coverMm: 2, maxDepthBelowRim: 50.25, minTipClearance: 1.5, deadVolume: 50 }
		},
		zones: [],
		liftedZ: 150,
		bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 400, y: 400, z: 200 } },
		tracks: {
			ot2: [
				{ id: 'ot2.home', label: 'Home', group: 'Start-Up', type: 'home' },
				{ id: 'ot2.lift1', label: 'Lift', group: 'Start-Up', type: 'lift' },
				{ id: 'ot2.sig.cal', label: 'Calibrated', type: 'signal', name: 'calibrated' },
				{ id: 'ot2.c1.move', label: 'Move To Scan', group: 'Cart 1', type: 'move', to: { x: 10, y: 20, z: 30 }, direct: false, zone: 'scan' },
				{ id: 'ot2.c1.check', label: 'Check Cart 1', group: 'Cart 1', type: 'checkCart', cart: 1, timeoutMs: 5000, offline: 'pause' },
				{
					id: 'ot2.c1.if',
					label: 'Cart 1',
					type: 'ifDecision',
					cart: 1,
					fill: [
						{ id: 'ot2.c1.fill.d1', label: 'Dispense X2', type: 'dispense', volume: 2.2, flowRate: 3.25, draw: true, hole: 'X2', cart: 1 },
						{ id: 'ot2.c1.fill.delay', label: 'Settle', type: 'delay', seconds: 3 }
					],
					skip: [{ id: 'ot2.c1.skip.out', label: 'Skipped', type: 'cartOutcome', cart: 1, outcome: 'skipped' }]
				}
			],
			arm: [
				{ id: 'arm.wait.cal', label: 'Wait Calibrated', type: 'waitFor', name: 'calibrated' },
				{ id: 'arm.grab', label: 'Play Grab', type: 'playArm', animation: { kind: 'move_set', id: 'ms1', name: 'Grab' }, recording: 'sp-x-arm.grab', jsonl: '{}', frameCount: 1, durationS: 1, startPose: [1, 2, 3, 4, 5, 6], endPose: [1, 2, 3, 4, 5, 6], arrivalTolerance: 150, hasFires: false }
			]
		},
		safeStop: [{ id: 'stop.lift', label: 'Lift', type: 'lift' }],
		runner: { lookahead: 1, armPiUrl: 'http://169.254.42.1:8000', armLinkLostMs: 3000 }
	};
}

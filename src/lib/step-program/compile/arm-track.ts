/**
 * The arm track every arm-line program shares (STEP-PROGRAM-1 §6), and the
 * recording names stamped once the program is built. The wax and reagent
 * compilers call these; both OT-2 tracks send the same signals
 * (calibrated · onStage:i · decided:i · filled:i · clear:i), so the arm plays
 * the same grab / withdraw / fail around either fill.
 *
 *   wait calibrated · play grab · signal onStage:1 ·
 *   per cart: wait decided:i · ifDecision i { fill: wait filled:i · withdraw (+ grab chained)
 *                                             skip: wait clear:i · fail · grab } · signal onStage:i+1
 *   (no chainGrab: the fill branch's grab of the next cart waits for clear:i, §14.8)
 *
 * §14.13: each animation plays at its own rateHz (a chained withdraw + grab at
 * the default rate, as the retired protocol mode's playChain did).
 */
import type { PlayArmStep, Step, StepProgram } from '../types';
import { DEFAULT_RATE_HZ } from '$lib/robot-arm/animation';
import { composePlay, stampJsonl, type ComposedPlay } from './arm';
import { ARRIVAL_TOLERANCE_STEPS } from './constants';
import { canonicalJson, hash8 } from './hash';
import type { ArmAnimationInput, CompileContext } from './index';

export interface ArmTrackInputs {
	carts: number;
	chainGrab: boolean;
	grab: ArmAnimationInput;
	withdraw: ArmAnimationInput;
	fail: ArmAnimationInput;
	/** inputs.arm.rateHz: the rate an animation without its own plays at. */
	rateHz?: number;
	/** The compiler's step-id registrar (refuses duplicates across both tracks). */
	id: (s: string) => string;
	/** The Start-Up group label. */
	startGroup: string;
}

export interface ArmTrack {
	arm: Step[];
	plays: { step: PlayArmStep; play: ComposedPlay }[];
}

export function buildArmTrack(o: ArmTrackInputs): ArmTrack {
	const { carts, grab, withdraw, fail, id } = o;
	const S = o.startGroup;
	const arm: Step[] = [];
	const plays: ArmTrack['plays'] = [];
	const signal = (sid: string, name: string, group: string, label: string): Step => ({ id: id(sid), type: 'signal', label, group, name });
	const waitFor = (sid: string, name: string, group: string, label: string): Step => ({ id: id(sid), type: 'waitFor', label, group, name });
	const play = (sid: string, label: string, group: string, parts: ArmAnimationInput[], from: number[] | null): { step: PlayArmStep; end: number[] } => {
		// §14.13: a single animation at its own rate (then arm.rateHz, then the default); a chain at the default, like the retired playChain.
		const rate = parts.length === 1 ? (parts[0].rateHz ?? o.rateHz) : DEFAULT_RATE_HZ;
		const p = composePlay(parts, from, rate, label);
		const step: PlayArmStep = {
			id: id(sid),
			type: 'playArm',
			label,
			group,
			animation: p.animation,
			recording: '',
			jsonl: p.jsonl,
			frameCount: p.frameCount,
			durationS: p.durationS,
			startPose: p.startPose,
			endPose: p.endPose,
			arrivalTolerance: ARRIVAL_TOLERANCE_STEPS,
			hasFires: p.hasFires
		};
		plays.push({ step, play: p });
		return { step, end: p.endPose };
	};
	arm.push(waitFor('arm.start.wait-calibrated', 'calibrated', S, 'Wait For Calibrated'));
	const g1 = play('arm.start.grab', 'Play Grab', S, [grab], null);
	arm.push(g1.step);
	arm.push(signal('arm.start.on-stage', 'onStage:1', S, 'Signal Cart 1 On Stage'));
	let here = g1.end;
	for (let i = 1; i <= carts; i++) {
		const G = `Cart ${i}`;
		const more = i < carts;
		arm.push(waitFor(`arm.c${i}.wait-decided`, `decided:${i}`, G, `Wait For Decided ${i}`));
		const fillSteps: Step[] = [];
		fillSteps.push(waitFor(`arm.c${i}.fill.wait-filled`, `filled:${i}`, G, `Wait For Filled ${i}`));
		let fillEnd: number[];
		if (o.chainGrab && more) {
			const p = play(`arm.c${i}.fill.withdraw-grab`, 'Play Withdraw And Grab', G, [withdraw, grab], here);
			fillSteps.push(p.step);
			fillEnd = p.end;
		} else {
			const p = play(`arm.c${i}.fill.withdraw`, 'Play Withdraw', G, [withdraw], here);
			fillSteps.push(p.step);
			fillEnd = p.end;
			if (more) {
				// The next grab waits until the OT-2 is back at the tube ('clear'), the protocol mode's gate for a grab.
				fillSteps.push(waitFor(`arm.c${i}.fill.wait-clear`, `clear:${i}`, G, `Wait For Clear ${i}`));
				const g = play(`arm.c${i}.fill.grab`, 'Play Grab', G, [grab], fillEnd);
				fillSteps.push(g.step);
				fillEnd = g.end;
			}
		}
		const skipSteps: Step[] = [waitFor(`arm.c${i}.skip.wait-clear`, `clear:${i}`, G, `Wait For Clear ${i}`)];
		const f = play(`arm.c${i}.skip.fail`, 'Play Fail', G, [fail], here);
		skipSteps.push(f.step);
		let skipEnd = f.end;
		if (more) {
			const g = play(`arm.c${i}.skip.grab`, 'Play Grab', G, [grab], skipEnd);
			skipSteps.push(g.step);
			skipEnd = g.end;
		}
		arm.push({ id: id(`arm.c${i}.decide`), type: 'ifDecision', label: `Fill Or Skip Cart ${i}`, group: G, cart: i, fill: fillSteps, skip: skipSteps });
		if (more) arm.push(signal(`arm.c${i}.on-stage-next`, `onStage:${i + 1}`, G, `Signal Cart ${i + 1} On Stage`));
		// Both branches end on the grab's last pose when another cart follows.
		here = fillEnd;
	}
	return { arm, plays };
}

/**
 * Recording names: 'sp-<hash8>-<stepId>', hash8 over the compiled content
 * (recording names blank, recording headers at the epoch, no compile time /
 * author); then the compile time goes into each recording header.
 */
export function stampRecordings(program: StepProgram, plays: ArmTrack['plays'], compilerVersion: string, ctx: CompileContext): void {
	const { meta, ...body } = program;
	const h = hash8(canonicalJson({ compilerVersion, meta: { ...meta, compiledAt: null, compiledBy: null, name: null }, body }));
	for (const { step } of plays) {
		step.recording = `sp-${h}-${step.id}`;
		step.jsonl = stampJsonl(step.jsonl, ctx.compiledAt);
	}
}

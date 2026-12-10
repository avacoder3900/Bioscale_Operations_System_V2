/**
 * The arm track's recordings, composed at compile time exactly as the
 * protocol mode composes a Play: buildPath (+ lead-in from where the arm is)
 * then composeAnimationJsonl. A chained withdraw + grab is flattened the way
 * the retired playChain() did (flattenSequence with automatic joins).
 */
import {
	buildPath,
	composeAnimationJsonl,
	DEFAULT_RATE_HZ,
	flattenSequence,
	type ResolvedKeyframe
} from '$lib/robot-arm/animation';
import { DEFAULT_JOINT_NAMES } from '$lib/robot-arm/recording-cleanup';
import type { ArmAnimationInput } from './index';

/** A fixed header time while composing; the real compile time is put in afterwards (the hash must not see it). */
export const EPOCH_ISO = new Date(0).toISOString();

export interface ComposedPlay {
	animation: { kind: 'move_set' | 'sequence'; id: string; name: string };
	jsonl: string;
	frameCount: number;
	durationS: number;
	startPose: number[];
	endPose: number[];
	hasFires: boolean;
}

/**
 * Compose one play. `parts` are played as one path (one = a plain play; two =
 * the chained withdraw + grab). `from` = where the arm is when it starts (the
 * previous play's end pose), null for the first play (it starts at its own
 * first pose, like Save To Pi).
 */
export function composePlay(parts: ArmAnimationInput[], from: number[] | null, rateHz: number | undefined, title: string): ComposedPlay {
	if (!parts.length) throw new Error('Nothing To Play');
	for (const p of parts) if (!p.keyframes?.length) throw new Error(`Animation ${p.name} Has No Steps`);
	const keyframes: ResolvedKeyframe[] =
		parts.length === 1
			? parts[0].keyframes
			: flattenSequence(parts.map((p) => ({ name: p.name, keyframes: p.keyframes, join: { durationS: null, easing: 'ease' as const } })));
	const rate = rateHz && rateHz > 0 ? rateHz : DEFAULT_RATE_HZ;
	const path = buildPath(keyframes, { rateHz: rate, leadIn: from ? { from } : null });
	const last = parts[parts.length - 1];
	const out = composeAnimationJsonl(path, {
		jointNames: DEFAULT_JOINT_NAMES,
		title,
		now: new Date(0),
		extras: { animate_kind: last.kind, animate_id: last.id, step_program: true }
	});
	return {
		animation: { kind: last.kind, id: parts.map((p) => p.id).join('+'), name: parts.map((p) => p.name).join(' + ') },
		jsonl: out.jsonl,
		frameCount: out.frames,
		durationS: out.durationS,
		startPose: [...path.goal[0]],
		endPose: [...path.goal[path.goal.length - 1]],
		hasFires: out.fires > 0
	};
}

/** Put the compile time into a recording header composed at EPOCH_ISO. */
export function stampJsonl(jsonl: string, iso: string): string {
	const nl = jsonl.indexOf('\n');
	const head = jsonl.slice(0, nl);
	return head.replace(`"timestamp":"${EPOCH_ISO}"`, `"timestamp":${JSON.stringify(iso)}`) + jsonl.slice(nl);
}

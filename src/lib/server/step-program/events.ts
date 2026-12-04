/**
 * Runner events → Movement Log rows (STEP-PROGRAM-1 §9.2). Pure.
 *
 * Every event is one robot_arm_moves row, `_id: sp-<runId>-<seq>` (the dedupe
 * key: a re-sent event collides on _id and is ignored), `from: 'Step Runner'`,
 * `runId` = the Step Program run:
 *   robot_command → device 'ot2', kind = the command's commandType, its params
 *                   (capped like the protocol-mode rows), durationMs, the robot's
 *                   own start / end, the line the Movement Log shows for OT-2 rows
 *   arm_call      → device 'arm', kind 'step_runner_arm_call'
 *   anything else → device 'link', kind 'step_runner_<kind>'
 */
import { camelTitle, commandTiming, keptParams, ot2CommandCancelled, ot2CommandError, ot2CommandLine } from '$lib/robot-arm/ot2-move-log';
import type { RunnerEvent, RunnerEventKind } from '$lib/step-program/types';

export const EVENT_KINDS: readonly RunnerEventKind[] = ['run_state', 'step_start', 'step_end', 'robot_command', 'arm_call', 'signal', 'var', 'cart', 'tips', 'link', 'note'];
export const MAX_EVENTS_PER_BATCH = 200;
const TRACKS = new Set(['ot2', 'arm', 'runner']);

export const eventRowId = (runId: string, seq: number) => `sp-${runId}-${seq}`;

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const str = (v: unknown, max = 300): string | null => (typeof v === 'string' && v.length ? v.slice(0, max) : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * Keep the well-formed events (seq a positive integer, a known kind), each
 * seq once. Returns them sorted by seq plus a count of what was dropped.
 */
export function cleanEvents(raw: unknown): { events: RunnerEvent[]; dropped: number } | { error: string } {
	if (!Array.isArray(raw)) return { error: 'events must be an array' };
	if (raw.length > MAX_EVENTS_PER_BATCH) return { error: `at most ${MAX_EVENTS_PER_BATCH} events per batch` };
	const bySeq = new Map<number, RunnerEvent>();
	let dropped = 0;
	for (const r of raw) {
		const e = obj(r);
		const seq = Number(e?.seq);
		const kind = e?.kind as RunnerEventKind;
		if (!e || !Number.isInteger(seq) || seq < 1 || !EVENT_KINDS.includes(kind) || bySeq.has(seq)) {
			dropped++;
			continue;
		}
		const track = TRACKS.has(String(e.track)) ? (e.track as RunnerEvent['track']) : 'runner';
		bySeq.set(seq, {
			seq,
			at: typeof e.at === 'string' ? e.at : '',
			track,
			stepId: typeof e.stepId === 'string' ? e.stepId.slice(0, 200) : null,
			kind,
			ok: e.ok !== false,
			...(num(e.durationMs) !== null ? { durationMs: num(e.durationMs)! } : {}),
			...(typeof e.error === 'string' ? { error: e.error.slice(0, 1000) } : {}),
			...(obj(e.detail) ? { detail: obj(e.detail)! } : {})
		});
	}
	return { events: [...bySeq.values()].sort((a, b) => a.seq - b.seq), dropped };
}

/** The event's own time, or `fallback` when the runner's clock string is unusable. */
export function eventAt(e: RunnerEvent, fallback: Date): Date {
	const t = new Date(e.at);
	return Number.isFinite(t.getTime()) ? t : fallback;
}

/** The event as stored on its row: capped so one event never bloats the log. */
function storedEvent(e: RunnerEvent): Record<string, unknown> {
	const s = JSON.stringify(e);
	if (s.length <= 4000) return e as unknown as Record<string, unknown>;
	const { detail: _d, ...rest } = e;
	return { ...rest, detailTruncated: s.slice(0, 4000) };
}

function linkLine(e: RunnerEvent): string {
	const d = e.detail ?? {};
	const title = camelTitle(e.kind);
	switch (e.kind) {
		case 'run_state':
			return `Run ${camelTitle(String(d.state ?? '?'))}${typeof d.reason === 'string' && d.reason ? `  ${d.reason}` : e.error ? `  ${e.error}` : ''}`;
		case 'step_start':
		case 'step_end':
			return `${title}  ${str(d.label) ?? e.stepId ?? ''}`.trim();
		case 'signal':
			return `Signal  ${str(d.name) ?? e.stepId ?? ''}`.trim();
		case 'var':
			return `Set ${str(d.name) ?? '?'}  ${JSON.stringify(d.value ?? null).slice(0, 80)}`;
		case 'cart': {
			const parts = [`Cart ${num(d.cart) ?? '?'}`];
			if (typeof d.barcode === 'string') parts.push(d.barcode || 'No Barcode');
			if (typeof d.decision === 'string') parts.push(camelTitle(d.decision));
			if (typeof d.outcome === 'string') parts.push(camelTitle(d.outcome));
			if (typeof d.reason === 'string' && d.reason) parts.push(d.reason);
			return parts.join('  ');
		}
		case 'tips':
			return `Tips  Next ${num(d.nextTipIndex) ?? '?'}${Array.isArray(d.used) && d.used.length ? `  Used ${d.used.join(', ')}` : ''}`;
		case 'link':
			return `Link ${camelTitle(String(d.peer ?? '?'))} ${d.up === false ? 'Down' : 'Up'}${num(d.rttMs) !== null ? `  ${num(d.rttMs)} ms` : ''}`;
		case 'note':
			return `Note  ${str(d.text, 200) ?? str(d.message, 200) ?? ''}`.trim();
		default:
			return title;
	}
}

/** The robot_arm_moves row for one runner event. */
export function eventToMoveRow(run: { _id: string; robot?: { _id?: string; name?: string } | null }, e: RunnerEvent, now: Date): Record<string, unknown> {
	const runId = String(run._id);
	const at = eventAt(e, now);
	const base: Record<string, unknown> = {
		_id: eventRowId(runId, e.seq),
		at,
		endAt: null,
		from: 'Step Runner',
		runId,
		seq: e.seq,
		robot: run.robot?._id ? { _id: String(run.robot._id), name: String(run.robot.name ?? '') } : undefined,
		what: e.stepId,
		ok: e.ok,
		error: e.error ?? null,
		durationMs: e.durationMs ?? null,
		movedBy: { _id: 'step-runner', username: 'Step Runner' },
		detail: storedEvent(e)
	};
	const d = e.detail ?? {};
	if (e.kind === 'robot_command') {
		const cmd = (obj(d.command) ?? d) as Record<string, unknown>;
		const commandType = str(cmd.commandType, 80) ?? str(d.commandType, 80) ?? 'command';
		const summary = { commandType, params: cmd.params ?? {}, status: cmd.status, startedAt: cmd.startedAt, completedAt: cmd.completedAt } as Parameters<typeof ot2CommandLine>[0];
		const timing = commandTiming(summary);
		const err = ot2CommandError(cmd as { error?: unknown });
		return {
			...base,
			device: 'ot2',
			kind: commandType,
			at: timing?.at ?? at,
			endAt: timing?.endAt ?? null,
			durationMs: e.durationMs ?? timing?.durationMs ?? null,
			params: keptParams(cmd.params) ?? undefined,
			commandId: str(d.robotCommandId, 80) ?? str(cmd.id, 80) ?? undefined,
			intent: str(cmd.intent, 20) ?? undefined,
			cancelled: ot2CommandCancelled(cmd as { status?: unknown; error?: unknown }) || undefined,
			error: e.error ?? err ?? null,
			ok: e.ok && cmd.status !== 'failed',
			line: ot2CommandLine(summary)
		};
	}
	if (e.kind === 'arm_call') {
		const method = str(d.method, 10) ?? '?';
		const path = str(d.path, 200) ?? '?';
		const status = num(d.status);
		const ms = num(d.ms);
		return {
			...base,
			device: 'arm',
			kind: 'step_runner_arm_call',
			durationMs: e.durationMs ?? ms,
			line: `Step Runner  ${method} ${path}${status !== null ? `  ${status}` : ''}${ms !== null ? `  ${Math.round(ms)} ms` : ''}`
		};
	}
	return {
		...base,
		device: 'link',
		kind: `step_runner_${e.kind}`,
		cart: e.kind === 'cart' ? (num(d.cart) ?? undefined) : undefined,
		line: linkLine(e)
	};
}

/**
 * The waits behind the runner's long-polls (STEP-PROGRAM-1 §8): assignment and
 * control. A waiting call watches step_program_runs through a change stream
 * and re-reads only when a matching change arrives, instead of re-reading on a
 * 300–500 ms timer (~67 reads per 20 s control poll before; ~1–4 now).
 *
 * Order: the stream is opened and its first server reply awaited BEFORE the
 * first read, so a write that lands between the read and the watch is still
 * in the stream (never missed). A safety re-read every SAFETY_READ_MS covers
 * anything the stream could still drop (an oplog-visibility edge, a resume
 * that skipped); it bounds the worst case to 5 s instead of the 20 s poll.
 *
 * No change stream (a standalone Mongo in tests, a watch that throws or fails
 * to open, a stream that errors mid-wait): the wait keeps going on a slow
 * re-read every FALLBACK_READ_MS (never the old 300 ms loop).
 *
 * The stream is closed on every exit: answer, deadline, abort, error.
 */
import { StepProgramRun } from '$lib/server/db';

/** With a live stream: a re-read this often anyway (missed-event guard). */
export const SAFETY_READ_MS = 5_000;
/** Without a stream: the slow re-read. */
export const FALLBACK_READ_MS = 2_500;
/** How long the stream's opening reply may take before the wait falls back. */
export const STREAM_OPEN_MS = 3_000;
/** How long a return waits for the stream's close (a killCursors) before leaving it to finish alone. */
const CLOSE_WAIT_MS = 1_000;

/** The slice of the driver's ChangeStream this file uses (iterator mode only). */
export interface RunStream {
	next(): Promise<unknown>;
	close(): Promise<void>;
	once(event: 'resumeTokenChanged', fn: () => void): unknown;
}

/** A read: `{ value }` ends the wait with that value; null keeps waiting. Throws pass through. */
export type RunCheck<T> = () => Promise<{ value: T } | null>;

type Wake = 'event' | 'error' | 'timer' | 'abort' | 'ready';

/** Opens a change stream on step_program_runs; separate so tests can count and fake it. */
export function openRunStream(pipeline: object[]): RunStream {
	const coll = (StepProgramRun as unknown as { collection?: { watch?: (p: object[], o: object) => RunStream } }).collection;
	if (!coll || typeof coll.watch !== 'function') throw new Error('Change Streams Not Available');
	// maxAwaitTimeMS: one getMore per this long while nothing changes.
	return coll.watch(pipeline, { maxAwaitTimeMS: SAFETY_READ_MS });
}

function timer(ms: number): { p: Promise<'timer'>; cancel: () => void } {
	let t: ReturnType<typeof setTimeout> | undefined;
	const p = new Promise<'timer'>((r) => (t = setTimeout(() => r('timer'), Math.max(0, ms))));
	return { p, cancel: () => clearTimeout(t) };
}

function aborted(signal?: AbortSignal): { p: Promise<'abort'>; cancel: () => void } {
	if (!signal) return { p: new Promise<'abort'>(() => {}), cancel: () => {} };
	if (signal.aborted) return { p: Promise.resolve('abort'), cancel: () => {} };
	let fn: () => void = () => {};
	const p = new Promise<'abort'>((r) => {
		fn = () => r('abort');
		signal.addEventListener('abort', fn, { once: true });
	});
	return { p, cancel: () => signal.removeEventListener('abort', fn) };
}

/** Races the given wakes against a timer and the abort signal; always clears both. */
async function race(ms: number, signal: AbortSignal | undefined, ...others: Promise<Wake>[]): Promise<Wake> {
	const t = timer(ms);
	const a = aborted(signal);
	try {
		return await Promise.race<Wake>([t.p, a.p, ...others]);
	} finally {
		t.cancel();
		a.cancel();
	}
}

/** The next change, as a promise that never rejects (a rejection is 'error'). */
const nextOf = (s: RunStream): Promise<Wake> =>
	Promise.resolve()
		.then(() => s.next())
		.then(
			() => 'event' as const,
			() => 'error' as const
		);

async function closeQuietly(s: RunStream, label: string): Promise<void> {
	try {
		const closing = Promise.resolve()
			.then(() => s.close())
			.catch((e) => console.error(`[step-program] ${label}: stream close failed:`, e instanceof Error ? e.message : e));
		await Promise.race([closing, new Promise((r) => setTimeout(r, CLOSE_WAIT_MS))]);
	} catch {
		/* never fails the call it ends */
	}
}

/**
 * Opens the stream and waits for its first server reply (the point from which
 * it sees every change). null = no stream: the caller polls slowly instead.
 */
async function openEstablished(pipeline: object[], deadline: number, signal: AbortSignal | undefined, label: string, open: (p: object[]) => RunStream): Promise<{ s: RunStream; pending: Promise<Wake> } | null> {
	let s: RunStream;
	try {
		s = open(pipeline);
	} catch (e) {
		console.warn(`[step-program] ${label}: no change stream, polling slowly:`, e instanceof Error ? e.message : e);
		return null;
	}
	let pending: Promise<Wake>;
	let first: Wake;
	try {
		const ready = new Promise<Wake>((r) => s.once('resumeTokenChanged', () => r('ready')));
		pending = nextOf(s);
		// Never past the call's own deadline: a short wait stays short.
		first = await race(Math.min(STREAM_OPEN_MS, deadline - Date.now()), signal, ready, pending);
	} catch (e) {
		await closeQuietly(s, label);
		console.warn(`[step-program] ${label}: change stream failed to open, polling slowly:`, e instanceof Error ? e.message : e);
		return null;
	}
	if (first === 'ready') return { s, pending };
	// A change already: the stream is open, and the first read comes next anyway.
	if (first === 'event') return { s, pending: nextOf(s) };
	await closeQuietly(s, label);
	if (first !== 'abort') console.warn(`[step-program] ${label}: change stream ${first === 'timer' ? 'did not open in time' : 'failed to open'}, polling slowly`);
	return null;
}

/**
 * Wait until `check` answers or the deadline passes (null). `check` runs once
 * at the start (after the stream is open), then on each matching change, on
 * the safety / fallback timer, and never at the deadline itself.
 */
export async function waitOnRuns<T>(o: {
	pipeline: object[];
	deadline: number;
	check: RunCheck<T>;
	signal?: AbortSignal;
	label: string;
	open?: (pipeline: object[]) => RunStream;
}): Promise<T | null> {
	const { deadline, check, signal, label } = o;
	// No wait asked (or already gone): one read, no stream.
	if (Date.now() >= deadline || signal?.aborted) {
		const r = await check();
		return r ? r.value : null;
	}
	let stream = await openEstablished(o.pipeline, deadline, signal, label, o.open ?? openRunStream);
	try {
		for (;;) {
			const r = await check();
			if (r) return r.value;
			const left = deadline - Date.now();
			if (left <= 0 || signal?.aborted) return null;
			const interval = stream ? SAFETY_READ_MS : FALLBACK_READ_MS;
			const wake = await race(Math.min(interval, left), signal, ...(stream ? [stream.pending] : []));
			if (wake === 'abort') return null;
			if (wake === 'timer' && Date.now() >= deadline) return null;
			if (wake === 'event' && stream) stream.pending = nextOf(stream.s);
			if (wake === 'error' && stream) {
				console.warn(`[step-program] ${label}: change stream ended, polling slowly`);
				await closeQuietly(stream.s, label);
				stream = null;
			}
		}
	} finally {
		if (stream) await closeQuietly(stream.s, label);
	}
}

// ── pipelines ─────────────────────────────────────────────────────────────

/** Changes to one run's controls or status (a lease or event bookkeeping write wakes nothing). */
export function controlPipeline(runId: string): object[] {
	return [
		{ $match: { 'documentKey._id': runId } },
		{
			$match: {
				$expr: {
					$or: [
						{ $ne: ['$operationType', 'update'] },
						{
							$gt: [
								{
									$size: {
										$filter: {
											input: { $objectToArray: { $ifNull: ['$updateDescription.updatedFields', {}] } },
											as: 'f',
											cond: { $regexMatch: { input: '$$f.k', regex: '^(control|status)(\\.|$)' } }
										}
									}
								},
								0
							]
						}
					]
				}
			}
		}
	];
}

/**
 * A run queued for this device: an insert (how runs are queued) carries the
 * whole document. An update that sets status back to queued carries no
 * deviceId, so any such update wakes the wait for one re-read (rare).
 */
export function assignmentPipeline(deviceId: string): object[] {
	return [
		{
			$match: {
				$or: [
					{ operationType: { $in: ['insert', 'replace'] }, 'fullDocument.deviceId': deviceId, 'fullDocument.status': 'queued' },
					{ operationType: 'update', 'updateDescription.updatedFields.status': 'queued' }
				]
			}
		}
	];
}

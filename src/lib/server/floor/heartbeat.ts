/**
 * The runner's heartbeat on the floor (Phase 2): stored locally at once, and a
 * summary (the newest heartbeat body) forwarded to the cloud's own heartbeat
 * route, which keeps doing everything it does today with it.
 *
 * How often: the design says one a minute. Two cloud checks read the heartbeat's
 * age, so the forwards are a little more often than that:
 *   - Start refuses a runner whose heartbeat is older than 60 s (RUNNER_FRESH_MS): idle, every 45 s.
 *   - The Robot Arm page trusts the runner's arm link for 30 s (RUNNER_LINK_FRESH_MS): during a run, every 20 s.
 * A change of the runner's state, run or acknowledged control is forwarded at once,
 * so Pause, Resume and Stop show in the cloud without waiting.
 *
 * The cloud's answer may carry a Pre-fetched cart list refresh; it is handed to the
 * runner on its next heartbeat to the floor.
 */
import { isOk, type CloudClient } from './cloud';

export const HEARTBEATS = 'floor_runner_heartbeats';
export const FORWARD_IDLE_MS = 45_000;
export const FORWARD_ACTIVE_MS = 20_000;
/** After a failed forward, the next try waits at least this long. */
const FORWARD_RETRY_MS = 10_000;

const ACTIVE = new Set(['preflight', 'running', 'paused', 'stopping']);

type Body = Record<string, any>;
/** A runner body's text field, trimmed and capped; null when it is not a non-empty string. */
export const str = (v: unknown, max = 120): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

interface DeviceState {
	lastForwardAt: number;
	lastTryAt: number;
	key: string;
	inFlight: Promise<void> | null;
	refresh: { runId: string; cartRefresh: unknown } | null;
	lastError: string | null;
	lastErrorAt: number | null;
}

/** What makes a heartbeat worth sending at once: the runner's state, its run, the run's state and acked controls. */
export function heartbeatKey(body: Body): string {
	const run = (body?.run && typeof body.run === 'object' ? body.run : {}) as Body;
	return [str(body?.state, 32), str(body?.runId, 64), str(run.state, 32), run.controlSeq ?? '', run.localControlSeq ?? ''].join('|');
}

export class HeartbeatRelay {
	private devices = new Map<string, DeviceState>();
	private readonly now: () => number;

	constructor(
		private readonly cloud: CloudClient,
		deps: { now?: () => number } = {}
	) {
		this.now = deps.now ?? Date.now;
	}

	private stateOf(deviceId: string): DeviceState {
		let s = this.devices.get(deviceId);
		if (!s) {
			s = { lastForwardAt: 0, lastTryAt: 0, key: '', inFlight: null, refresh: null, lastError: null, lastErrorAt: null };
			this.devices.set(deviceId, s);
		}
		return s;
	}

	/** Whether this heartbeat goes to the cloud now. */
	due(deviceId: string, body: Body): boolean {
		const s = this.stateOf(deviceId);
		if (s.inFlight) return false;
		const now = this.now();
		if (s.lastError && now - s.lastTryAt < FORWARD_RETRY_MS) return false;
		if (heartbeatKey(body) !== s.key) return true;
		const every = ACTIVE.has(String(body?.state)) || ACTIVE.has(String(body?.run?.state)) ? FORWARD_ACTIVE_MS : FORWARD_IDLE_MS;
		return now - s.lastForwardAt >= every;
	}

	/** Sends the heartbeat when due; never throws, never waits for the cloud. Returns the send, or null. */
	offer(deviceId: string, body: Body): Promise<void> | null {
		if (!this.due(deviceId, body)) return null;
		const s = this.stateOf(deviceId);
		s.lastTryAt = this.now();
		const key = heartbeatKey(body);
		s.inFlight = this.cloud
			.post('heartbeat', body)
			.then((ans) => {
				if (isOk(ans.status)) {
					s.lastForwardAt = this.now();
					s.key = key;
					s.lastError = null;
					const cr = (ans.body as Body | null)?.cartRefresh;
					const runId = str(body?.runId, 64);
					if (cr && runId) s.refresh = { runId, cartRefresh: cr };
				} else {
					s.lastError = `${ans.status ?? 'No Answer'}: ${ans.error ?? ''}`.slice(0, 300);
					s.lastErrorAt = this.now();
				}
			})
			.catch((e) => {
				s.lastError = e instanceof Error ? e.message.slice(0, 300) : String(e);
				s.lastErrorAt = this.now();
			})
			.finally(() => {
				s.inFlight = null;
			});
		return s.inFlight;
	}

	/** The cloud's cart list refresh for this run, handed out once. */
	takeRefresh(deviceId: string, runId: string | null): unknown {
		const s = this.devices.get(deviceId);
		if (!s?.refresh || !runId || s.refresh.runId !== runId) return undefined;
		const out = s.refresh.cartRefresh;
		s.refresh = null;
		return out;
	}

	status(): Record<string, { lastForwardAt: string | null; lastError: string | null; lastErrorAt: string | null }> {
		const iso = (t: number | null) => (t ? new Date(t).toISOString() : null);
		return Object.fromEntries([...this.devices].map(([id, s]) => [id, { lastForwardAt: iso(s.lastForwardAt), lastError: s.lastError, lastErrorAt: iso(s.lastErrorAt) }]));
	}
}

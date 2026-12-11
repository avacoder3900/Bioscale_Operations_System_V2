/**
 * The floor's background work inside the floor BIMS process: the local database,
 * the mirror's change streams and the outbox's forward loop. No separate service.
 *
 * Started lazily (hooks.server.ts init, or the first floor route call) and only
 * when floorEnabled(). One instance per process: it lives on globalThis, so a
 * vite dev hot reload that re-runs this module finds it, stops the old one and
 * starts a fresh one with the new code.
 *
 * Connections are retried in the background; until they are up every floor
 * route falls back to today's behaviour.
 */
import { env } from '$env/dynamic/private';
import { floorConfig, scrub, type FloorConfig } from './config';
import { openLocalDb, openSourceDb, type FloorDb, type SourceDb } from './db';
import { Mirror, type CollStatus } from './mirror';
import { MIRROR_SPECS } from './mirror-spec';
import { Outbox, type OutboxStatus } from './outbox';
import { cloudSender } from './forward';
import { liveQueuedApiSender } from './api-client';
import { CloudClient } from './cloud';
import { HeartbeatRelay } from './heartbeat';
import type { FloorRuntime } from './handlers';
import { EventEmitter } from 'node:events';
import { confirmLease, leaseLost, leaseSummary, type OwnedCtx } from './owned';
import { applyRequests } from './requests';
import { runIdOfScope } from './scope';
import { SNAPSHOTS, SNAPSHOT_REFRESH_MS, refreshSnapshot } from './start';
import type { OutboxEntry } from './outbox';
import { writable, type Doc } from './db';

const CONNECT_RETRY_MS = 15_000;
const KEY = Symbol.for('bims.floor.runtime');
/** Phase 3: the office's requests are read this often (and say whether the cloud answers). */
export const REQUEST_POLL_MS = 5_000;
/** The cloud counts as online while it answered within this long. */
export const ONLINE_WINDOW_MS = 20_000;

export interface FloorStatus {
	enabled: true;
	localConnected: boolean;
	mirrorSource: 'FLOOR_MIRROR_URI' | 'MONGODB_URI';
	cloudUrl: string;
	mirror: { ready: boolean; collections: CollStatus[] };
	outbox: OutboxStatus | null;
	heartbeats: ReturnType<HeartbeatRelay['status']>;
	startError: string | null;
	/** Phase 3 (FLOOR_OWNS_RUNS=1); absent when off. */
	runs?: {
		floorId: string;
		cloudOnline: boolean;
		lastCloudAnswerAt: string | null;
		leasesHeld: Doc[];
		provisionalLeases: number;
		leasesLost: Doc[];
		parked: Doc[];
		snapshots: { robotId: string; takenAt: string | null; error: string | null }[];
		lastRequestError: string | null;
	};
}

export class Runtime implements FloorRuntime {
	private localDb: FloorDb | null = null;
	private source: SourceDb | null = null;
	mirror: Mirror | null = null;
	outbox: Outbox | null = null;
	readonly cloud: CloudClient;
	readonly heartbeats: HeartbeatRelay;
	private stopped = false;
	private startError: string | null = null;
	private timer: ReturnType<typeof setTimeout> | null = null;
	private wakeStart: (() => void) | null = null;
	readonly started: Promise<void>;
	/** Phase 3: what long-polls on the floor's own runs wait on. */
	readonly bus = new EventEmitter();
	private pollTimer: ReturnType<typeof setTimeout> | null = null;
	private lastSnapshotSweep = 0;
	private lastRequestError: string | null = null;

	constructor(readonly cfg: FloorConfig) {
		this.bus.setMaxListeners(0);
		this.cloud = new CloudClient(cfg);
		this.heartbeats = new HeartbeatRelay(this.cloud);
		this.started = this.start();
	}

	local(): FloorDb | null {
		return this.localDb?.isConnected() ? this.localDb : null;
	}

	/** Phase 3: the floor's own runs, while FLOOR_OWNS_RUNS is on and the local database is up. */
	ownedCtx(): OwnedCtx | null {
		const db = this.local();
		if (!this.cfg.ownsRuns || !db) return null;
		return { db, outbox: this.outbox, bus: this.bus, floorId: this.cfg.floorId };
	}

	/** Phase 3: true while the cloud has answered within ONLINE_WINDOW_MS (the request poll keeps it fresh). */
	cloudOnline(): boolean {
		return this.cloud.lastAnswerAt > 0 && Date.now() - this.cloud.lastAnswerAt <= ONLINE_WINDOW_MS;
	}

	/** Phase 3 outbox hooks: a run_created the cloud took confirms the lease; a lease the cloud no longer gives is dropped. */
	private async onSent(e: OutboxEntry): Promise<void> {
		const ctx = this.ownedCtx();
		const runId = runIdOfScope(e.scope);
		if (!ctx || !runId) return;
		if (e.kind === 'run_created') await confirmLease(ctx, runId);
	}

	private async onParked(e: OutboxEntry, error: string, detail: Doc | undefined): Promise<void> {
		const ctx = this.ownedCtx();
		const runId = runIdOfScope(e.scope);
		const lease = detail?.lease as { owner?: string } | null | undefined;
		if (!ctx || !runId || !lease?.owner) return;
		if (lease.owner !== `floor:${this.cfg.floorId}`) await leaseLost(ctx, runId, error);
	}

	/** Phase 3: one read of the office's requests and the reclaimed scopes; each Stop is applied to the floor's copy. */
	async pollRequests(): Promise<void> {
		const ctx = this.ownedCtx();
		if (!ctx) return;
		const ans = await this.cloud.floorGet('requests', { floorId: this.cfg.floorId });
		if (ans.status !== 200) {
			this.lastRequestError = `${ans.status ?? 'No Answer'}: ${ans.error ?? ''}`.slice(0, 200);
			return;
		}
		this.lastRequestError = null;
		await applyRequests(ctx, (ans.body ?? {}) as { requests?: Doc[]; reclaimed?: string[] });
	}

	/** Phase 3: every stored Start Snapshot is taken again every SNAPSHOT_REFRESH_MS while the cloud answers. */
	private async sweepSnapshots(): Promise<void> {
		const ctx = this.ownedCtx();
		if (!ctx || !this.cloudOnline() || Date.now() - this.lastSnapshotSweep < SNAPSHOT_REFRESH_MS) return;
		this.lastSnapshotSweep = Date.now();
		const rows = await writable(ctx.db, SNAPSHOTS).find({}, { projection: { _id: 1 } }).toArray();
		for (const r of rows) await refreshSnapshot(ctx.db, String(r._id)).catch((e) => console.warn('[floor] snapshot refresh:', e instanceof Error ? e.message : e));
	}

	private schedulePoll(): void {
		if (this.stopped || !this.cfg.ownsRuns) return;
		this.pollTimer = setTimeout(async () => {
			try {
				await this.pollRequests();
				await this.sweepSnapshots();
			} catch (e) {
				this.lastRequestError = e instanceof Error ? e.message.slice(0, 200) : String(e);
			}
			this.schedulePoll();
		}, REQUEST_POLL_MS);
	}

	private async retry<T>(what: string, open: () => Promise<T>): Promise<T | null> {
		while (!this.stopped) {
			try {
				return await open();
			} catch (e) {
				const msg = `${what}: ${scrub(e instanceof Error ? e.message : String(e)).slice(0, 200)}`;
				if (msg !== this.startError) console.warn(`[floor] ${msg}; retrying every ${CONNECT_RETRY_MS / 1000} s`);
				this.startError = msg;
				if (this.stopped) break;
				await new Promise<void>((r) => {
					this.timer = setTimeout(r, CONNECT_RETRY_MS);
					this.wakeStart = r;
				});
			}
		}
		return null;
	}

	private async start(): Promise<void> {
		const local = await this.retry('Local Database', () => openLocalDb(this.cfg.localUri));
		if (!local || this.stopped) return void (await local?.close());
		this.localDb = local;
		this.outbox = new Outbox(
			local,
			cloudSender(this.cloud, this.cfg.floorId, liveQueuedApiSender(this.cfg.cloudUrl)),
			this.cfg.ownsRuns ? { onSent: (e) => this.onSent(e), onParked: (e, err, d) => this.onParked(e, err, d) } : {}
		);
		this.outbox.start();
		if (this.cfg.ownsRuns) {
			this.schedulePoll();
			console.log(`[floor] Phase 3 on: step runs are made and owned on this floor (floor:${this.cfg.floorId})`);
		}
		const source = await this.retry('Mirror Source', () => openSourceDb(this.cfg.mirrorUri));
		if (!source || this.stopped) return void (await source?.close());
		this.source = source;
		this.startError = null;
		this.mirror = new Mirror(MIRROR_SPECS, source, local);
		this.mirror.start();
		console.log(`[floor] local database up; mirror following ${MIRROR_SPECS.length} collections`);
	}

	async stop(): Promise<void> {
		this.stopped = true;
		if (this.timer) clearTimeout(this.timer);
		if (this.pollTimer) clearTimeout(this.pollTimer);
		this.wakeStart?.();
		await this.mirror?.stop().catch(() => {});
		await this.outbox?.stop().catch(() => {});
		await this.source?.close().catch(() => {});
		await this.localDb?.close().catch(() => {});
	}

	async status(): Promise<FloorStatus> {
		return {
			enabled: true,
			localConnected: !!this.local(),
			mirrorSource: this.cfg.mirrorUsesMainUri ? 'MONGODB_URI' : 'FLOOR_MIRROR_URI',
			cloudUrl: this.cfg.cloudUrl,
			mirror: { ready: !!this.mirror?.ready(), collections: this.mirror?.status() ?? [] },
			outbox: this.local() && this.outbox ? await this.outbox.status().catch(() => null) : null,
			heartbeats: this.heartbeats.status(),
			startError: this.startError,
			...(this.cfg.ownsRuns ? { runs: await this.runsStatus() } : {})
		};
	}

	private async runsStatus(): Promise<NonNullable<FloorStatus['runs']>> {
		const db = this.local();
		const iso = (t: unknown) => (t ? new Date(t as string).toISOString() : null);
		const leases = db ? await leaseSummary(db).catch(() => null) : null;
		const parked = db && this.outbox ? await this.outbox.parkedList().catch(() => []) : [];
		const snaps = db ? await writable(db, SNAPSHOTS).find({}, { projection: { _id: 1, takenAt: 1, error: 1 } }).toArray().catch(() => []) : [];
		return {
			floorId: this.cfg.floorId,
			cloudOnline: this.cloudOnline(),
			lastCloudAnswerAt: this.cloud.lastAnswerAt ? new Date(this.cloud.lastAnswerAt).toISOString() : null,
			leasesHeld: leases?.held ?? [],
			provisionalLeases: leases?.provisional ?? 0,
			leasesLost: leases?.lost ?? [],
			parked,
			snapshots: snaps.map((s) => ({ robotId: String(s._id), takenAt: iso(s.takenAt), error: (s.error as string | null) ?? null })),
			lastRequestError: this.lastRequestError
		};
	}
}

type Holder = { [KEY]?: Runtime };

/** The running floor, started on first use; null when the local database is switched off. */
export function floorRuntime(e: Record<string, string | undefined> = env): Runtime | null {
	const cfg = floorConfig(e);
	if (!cfg) return null;
	const g = globalThis as Holder;
	const cur = g[KEY];
	// A hot reload re-ran this module: the old instance runs the old code.
	if (cur && !(cur instanceof Runtime)) {
		void (cur as Runtime).stop();
		delete g[KEY];
	}
	g[KEY] ??= new Runtime(cfg);
	return g[KEY]!;
}

/** Stops the floor's background work (hot reload, tests). */
export async function stopFloor(): Promise<void> {
	const g = globalThis as Holder;
	const cur = g[KEY];
	delete g[KEY];
	await cur?.stop();
}

const hot = (import.meta as unknown as { hot?: { dispose(fn: () => void): void } }).hot;
hot?.dispose(() => void stopFloor());

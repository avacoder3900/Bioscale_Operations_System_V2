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
import { CloudClient } from './cloud';
import { HeartbeatRelay } from './heartbeat';
import type { FloorRuntime } from './handlers';

const CONNECT_RETRY_MS = 15_000;
const KEY = Symbol.for('bims.floor.runtime');

export interface FloorStatus {
	enabled: true;
	localConnected: boolean;
	mirrorSource: 'FLOOR_MIRROR_URI' | 'MONGODB_URI';
	cloudUrl: string;
	mirror: { ready: boolean; collections: CollStatus[] };
	outbox: OutboxStatus | null;
	heartbeats: ReturnType<HeartbeatRelay['status']>;
	startError: string | null;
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

	constructor(readonly cfg: FloorConfig) {
		this.cloud = new CloudClient(cfg);
		this.heartbeats = new HeartbeatRelay(this.cloud);
		this.started = this.start();
	}

	local(): FloorDb | null {
		return this.localDb?.isConnected() ? this.localDb : null;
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
		this.outbox = new Outbox(local, cloudSender(this.cloud));
		this.outbox.start();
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
			startError: this.startError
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

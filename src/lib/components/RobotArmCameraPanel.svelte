<script lang="ts">
	/**
	 * ARM-02 — live view of a camera mounted on the robot arm.
	 *
	 * Mounted in the arm +layout.svelte, so the SvelteKit layout instance (and
	 * therefore this component and its stream) survives navigation between the
	 * arm tabs. Switching tabs does not restart the feed.
	 *
	 * H.264 video only, played straight from the Pi (video.py): a WebSocket
	 * first (the Cloudflare tunnel lumps HTTP responses), the HTTP stream for a
	 * Pi without video.ws. The Pi's origins are raced with a small status
	 * request: its Tailscale name (~0.1 s on the tailnet) and its Cloudflare
	 * tunnel. The first to answer wins.
	 *
	 * No still-frame fallback (removed 2026-12-04, Alejandro): when video cannot
	 * play, the box says "No Video: <reason>" with a Retry button, and tries
	 * again on its own every 30 s. A Pi refusal (too hot, paused for a heat
	 * test, viewer cap) carries its own operator-ready reason.
	 */
	import { untrack } from 'svelte';
	import type { CameraStatus } from '$lib/server/robot-arm-client';
	import RotatedFrame from '$lib/components/robot-arm/RotatedFrame.svelte';
	import { cameraRotation } from '$lib/robot-arm/camera-rotation.svelte';
	import {
		VIDEO_RESOLUTIONS,
		VideoRefused,
		VideoSocketUnavailable,
		VideoUnsupported,
		playH264Stream,
		videoSupported,
		type VideoPlayStats,
		type VideoResolution
	} from '$lib/robot-arm/h264-stream';

	interface Props {
		cameras: CameraStatus[];
		camerasError: string | null;
		armReachable: boolean;
	}

	// Pi heat / Wi-Fi, servo temperatures and Torque moved to the ARM
	// CONNECTION panel on 2026-10-28; this card is the picture only.
	let { cameras, camerasError, armReachable }: Props = $props();

	// Deliberately not `as const`: these are compared against and bound to
	// values that arrive as plain number/string from localStorage and <select>,
	// and a literal-union type here only produces cast noise at every use site.
	const DIRECT_FPS_OPTIONS: number[] = [20, 30];
	const SIZES = { S: 320, M: 480, L: 640 };
	type SizeKey = keyof typeof SIZES;
	const SIZE_KEYS = Object.keys(SIZES) as SizeKey[];
	// Pixels requested from the Pi, separate from the size drawn on screen
	// (2026-12-03, Alejandro: 480p / 720p / 1080p).
	type ResolutionKey = VideoResolution;
	// Failed attempts in a row before the box says No Video (a Pi refusal says it at once).
	const VIDEO_MAX_FAILURES = 3;
	// While No Video is shown, try again this often on our own.
	const AUTO_RETRY_MS = 30_000;
	// Video bitrate in kbit/s; 0 = Auto (constant quality under the Pi's
	// per-resolution ceiling). A number is the target the Pi encodes at.
	// Auto, 0.5, 1, 3 Mbit/s, default Auto (Alejandro, 2026-12-09).
	const BITRATE_OPTIONS: number[] = [0, 500, 1000, 3000];
	// Saved bitrates from before 2026-12-09 are dropped once so every viewer starts on Auto.
	const BITRATE_MENU_VERSION = 2;
	// Auto Ceiling in kbit/s: the most Auto may spend while the arm moves (2026-12-09).
	// At 1 Mbit/s 720p the encoder ran out of bits during motion and the picture tore.
	const AUTO_CEILING_OPTIONS: number[] = [2000, 3000, 4000];
	const STORAGE_KEY = 'bims.armCamera.v1';
	const PROBE_TIMEOUT_MS = 8000;

	// Operator-facing reasons, shown as "No Video: <reason>" (2026-12-04).
	const NO_VIDEO = {
		unreachable: "Can't Reach The Arm Pi",
		browser: "This Browser Can't Play H.264",
		lost: 'Connection Lost'
	};

	// A frame older than this is called out: a frozen picture that reads as
	// live is the dangerous failure here.
	const STALE_AFTER_MS = 3000;

	// Resolved by the reconcile effect below, never seeded from `cameras` here:
	// a one-shot seed captures an empty list on first paint and never recovers.
	let selected = $state('');
	let directFps = $state<number>(30);
	let bitrate = $state<number>(0);
	let autoCeiling = $state<number>(3000);
	let size = $state<SizeKey>('M');
	let resolution = $state<ResolutionKey>('480p');
	let collapsed = $state(false);

	let frameCount = $state(0);
	let lastFrameAt = $state<number | null>(null);
	let now = $state(Date.now());
	let tabVisible = $state(true);

	// --- route to the Pi -----------------------------------------------------
	let cred = $state<{ origin: string; token: string; expiresAt: number } | null>(null);
	// The video effect follows this, not `cred`: a token refresh replaces `cred`
	// every 15 min and must not restart a playing stream.
	let haveRoute = $derived(cred !== null);
	// Plain variable: a route race is in flight (auto-retry leaves it alone).
	let racing = false;
	// Which raced origin won, for the health strip.
	let route = $state<'tailnet' | 'tunnel' | 'public' | null>(null);
	// Recent frame times, for a measured (not requested) frame rate.
	let frameTimes: number[] = [];
	let measuredFps = $state<number | null>(null);
	// Plain variable, not $state, on purpose: this is control flow for an
	// effect that also reads it, and a reactive flag there re-triggers the very
	// effect that sets it. Retry clears it and bumps retryTick.
	let negotiated = false;
	let retryTick = $state(0);
	// No route answered (or BIMS could not mint a token).
	let routeFailed = $state(false);
	// Why there is no video, once we have stopped trying for now; null while it plays or connects.
	let noVideo = $state<string | null>(null);
	// Failed video attempts in a row, for "Reconnecting…".
	let attemptFailures = $state(0);

	// --- H.264 video state -----------------------------------------------------
	let videoState = $state<'off' | 'trying' | 'on'>('off');
	let videoKbps = $state<number | null>(null);
	// Delay the play-out buffer adds (the tunnel delivers in lumps at first).
	let videoDelayMs = $state<number | null>(null);
	let videoGaveUp = $state(false);
	// WebSocket first: the Cloudflare tunnel holds the first ~30 s of an HTTP
	// response back in 64 KB lumps, WebSocket messages it passes straight on.
	// Plain variable: set once per visit when the socket cannot open (an older
	// Pi), and the HTTP route is used from then on.
	let socketUnavailable = false;

	// Checked in an effect, not at setup: videoSupported() reads browser globals.
	$effect(() => {
		if (!videoSupported()) noVideo = NO_VIDEO.browser;
	});

	let selectedStatus = $derived(cameras.find((c) => c.name === selected) ?? null);
	let running = $derived(collapsed ? false : tabVisible && !!selected);
	// Only meaningful while we are actually asking for frames. A deliberately
	// paused feed is not stale, and labelling it "stale" would train the
	// operator to ignore the one warning that matters.
	let stale = $derived(running && videoState === 'on' && lastFrameAt !== null && now - lastFrameAt > STALE_AFTER_MS);
	let reconnecting = $derived(!noVideo && videoState !== 'on' && attemptFailures > 0);

	// Server-reported geometry, e.g. [480, 640, 3] -> "640x480".
	let reportedSize = $derived(
		selectedStatus?.actual_size && selectedStatus.actual_size.length >= 2
			? `${selectedStatus.actual_size[1]}x${selectedStatus.actual_size[0]}`
			: selectedStatus
				? `${selectedStatus.requested.width}x${selectedStatus.requested.height}`
				: null
	);

	// Frame geometry for the rotated viewport. The decoded video's own size is
	// the truth; the Pi's report covers the gap before the first frame.
	let naturalSize = $state<[number, number] | null>(null);
	let frameDims = $derived.by((): [number, number] => {
		if (naturalSize) return naturalSize;
		const a = selectedStatus?.actual_size;
		if (a && a.length >= 2) return [a[1], a[0]];
		if (selectedStatus) return [selectedStatus.requested.width, selectedStatus.requested.height];
		return [4, 3];
	});
	let quarterTurn = $derived(cameraRotation.deg === 90 || cameraRotation.deg === 270);
	// The size menu sets the picture's long edge, so a camera on its side
	// does not come out ~1.8x taller than the same size upright.
	let viewportMaxWidth = $derived(
		quarterTurn ? Math.round((SIZES[size] * frameDims[1]) / frameDims[0]) : SIZES[size]
	);

	$effect(() => cameraRotation.restore());
	// Another camera has its own geometry; wait for its first frame.
	$effect(() => {
		void selected;
		naturalSize = null;
	});

	// --- persistence ------------------------------------------------------
	// Restore once. This effect tracks `cameras`, which changes identity on
	// every layout invalidation; without the guard a background data refresh
	// would silently yank the operator's current camera back to the saved one.
	let restored = false;
	let savedSelected: string | null = null;
	$effect(() => {
		if (restored) return;
		restored = true;
		try {
			const raw = localStorage.getItem(STORAGE_KEY);
			if (!raw) return;
			const saved = JSON.parse(raw);
			if (
				saved.bitrateMenu === BITRATE_MENU_VERSION &&
				typeof saved.bitrate === 'number' &&
				BITRATE_OPTIONS.includes(saved.bitrate)
			) {
				bitrate = saved.bitrate;
			}
			if (typeof saved.autoCeiling === 'number' && AUTO_CEILING_OPTIONS.includes(saved.autoCeiling)) {
				autoCeiling = saved.autoCeiling;
			}
			if (typeof saved.directFps === 'number' && DIRECT_FPS_OPTIONS.includes(saved.directFps)) {
				directFps = saved.directFps;
			}
			if (saved.size in SIZES) size = saved.size;
			if (VIDEO_RESOLUTIONS.includes(saved.resolution)) resolution = saved.resolution;
			if (typeof saved.collapsed === 'boolean') collapsed = saved.collapsed;
			// Remembered, not applied: the camera list may still be empty at this
			// point. The reconcile effect applies it once we know what exists.
			if (typeof saved.selected === 'string') savedSelected = saved.selected;
		} catch {
			// A corrupt preference must never stop the feed rendering.
		}
	});

	// Keep the selection pointing at a camera that actually exists. Stays
	// reactive on `cameras` on purpose: the list can arrive empty on first
	// paint (Pi unreachable, or populated by a later invalidate), and it can
	// lose a camera the operator was watching. Both cases must self-heal
	// rather than leave a blank panel next to a populated dropdown.
	$effect(() => {
		if (cameras.length === 0) return;
		const current = untrack(() => selected);
		if (cameras.some((c) => c.name === current)) return;
		const preferred =
			savedSelected && cameras.some((c) => c.name === savedSelected) ? savedSelected : null;
		selected = preferred ?? cameras[0].name;
	});

	$effect(() => {
		const snapshot = JSON.stringify({ directFps, bitrate, bitrateMenu: BITRATE_MENU_VERSION,
			autoCeiling, size, resolution, collapsed, selected });
		try {
			localStorage.setItem(STORAGE_KEY, snapshot);
		} catch {
			// Private mode / quota. Preferences are a nicety, not a requirement.
		}
	});

	// --- pause when the tab is backgrounded --------------------------------
	$effect(() => {
		const onVis = () => (tabVisible = document.visibilityState === 'visible');
		document.addEventListener('visibilitychange', onVis);
		onVis();
		return () => document.removeEventListener('visibilitychange', onVis);
	});

	// --- clock, only while something is on screen --------------------------
	$effect(() => {
		if (collapsed) return;
		const id = setInterval(() => (now = Date.now()), 1000);
		return () => clearInterval(id);
	});

	// --- route negotiation ---------------------------------------------------
	// Once per mount (and again on Retry), the first time a camera is watched.
	// A status request, not a picture: it proves the origin answers and the
	// token is accepted, and it costs the Pi nothing.
	function probe(origin: string, token: string): Promise<string> {
		const ctl = new AbortController();
		const timer = setTimeout(() => ctl.abort(), PROBE_TIMEOUT_MS);
		return fetch(`${origin}/cameras/video/status?token=${encodeURIComponent(token)}&t=${Date.now()}`, {
			signal: ctl.signal,
			cache: 'no-store',
			credentials: 'omit',
			referrerPolicy: 'no-referrer'
		})
			.then((res) => {
				if (!res.ok) throw new Error(`HTTP ${res.status}`);
				return origin;
			})
			.finally(() => clearTimeout(timer));
	}

	$effect(() => {
		const name = selected;
		void retryTick;
		if (!name || !running || negotiated || !videoSupported()) return;
		negotiated = true;
		routeFailed = false;
		racing = true;

		let cancelled = false;
		(async () => {
			// TLS setup and DNS on the very first request can lose a cold race,
			// hence a wide timeout plus a couple of retries, still bounded.
			const ATTEMPTS = 3;
			for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
				if (cancelled) return;
				try {
					const res = await fetch('/api/robot-arm/cameras/stream-url');
					if (!res.ok) throw new Error(`HTTP ${res.status}`);
					const body = await res.json();
					if (cancelled) return;
					// available:false is a settled answer (no public origin, or the
					// Pi cannot mint): retrying now cannot change it.
					if (!body?.available || !body.token) break;
					const origins: string[] = Array.isArray(body.origins)
						? body.origins.map(String)
						: body.origin
							? [String(body.origin)]
							: [];
					if (!origins.length) break;
					const token = String(body.token);
					const origin = await Promise.any(origins.map((o) => probe(o, token)));
					if (cancelled) return;
					cred = { origin, token, expiresAt: Date.now() + Number(body.expiresInS ?? 900) * 1000 };
					route = routeOf(origin);
					return;
				} catch {
					// Never log the failure: the URL carries the credential.
					if (cancelled || attempt === ATTEMPTS) break;
					await new Promise((r) => setTimeout(r, 1500 * attempt));
				}
			}
			if (cancelled) return;
			routeFailed = true;
			noVideo = NO_VIDEO.unreachable;
		})().finally(() => {
			if (!cancelled) racing = false;
		});

		return () => {
			cancelled = true;
			racing = false;
			// Unmounted or paused mid-race: let the next watch race again.
			if (!untrack(() => cred)) negotiated = false;
		};
	});

	function routeOf(origin: string): 'tailnet' | 'tunnel' | 'public' {
		if (/\.ts\.net$/.test(origin)) return 'tailnet';
		if (/\.trycloudflare\.com$/.test(origin)) return 'tunnel';
		return 'public';
	}

	function noteFrame() {
		const t = Date.now();
		frameCount += 1;
		lastFrameAt = t;
		frameTimes.push(t);
		if (frameTimes.length > 20) frameTimes.shift();
		measuredFps =
			frameTimes.length >= 2
				? Math.round(((frameTimes.length - 1) * 10000) / (t - frameTimes[0])) / 10
				: null;
	}

	// Re-mint before the camera token runs out (the Pi's default is 15 min),
	// keeping the origin that won the race as long as it is still offered.
	async function refreshToken(): Promise<boolean> {
		try {
			const res = await fetch('/api/robot-arm/cameras/stream-url');
			if (!res.ok) return false;
			const body = await res.json();
			const c = untrack(() => cred);
			if (!body?.available || !body.token || !c) return false;
			const offered: string[] = Array.isArray(body.origins)
				? body.origins.map(String)
				: [String(body.origin)];
			if (!offered.includes(c.origin)) return false;
			cred = {
				origin: c.origin,
				token: String(body.token),
				expiresAt: Date.now() + Number(body.expiresInS ?? 900) * 1000
			};
			return true;
		} catch {
			return false;
		}
	}

	// Try again: a new route race if none answered, else a new video attempt.
	function retry() {
		if (!videoSupported() || racing) return;
		if (untrack(() => routeFailed) || !untrack(() => cred)) {
			negotiated = false;
			cred = null;
			route = null;
			retryTick += 1;
		}
		attemptFailures = 0;
		videoGaveUp = false;
	}

	// While No Video is on screen and someone is watching, try again every 30 s,
	// so the feed comes back by itself after a heat pause or a cool-down.
	$effect(() => {
		if (!noVideo || !running || !videoSupported()) return;
		const id = setInterval(retry, AUTO_RETRY_MS);
		return () => clearInterval(id);
	});

	// The line under the picture (wording set by Alejandro 2026-12-04).
	let stripText = $derived.by(() => {
		const parts: string[] = [];
		if (reportedSize) parts.push(`Camera Resolution: ${reportedSize}`);
		if (noVideo && videoState !== 'on') {
			parts.push('No Video');
			return parts.join(' · ');
		}
		const tunnel = route === 'tailnet' ? 'Tailscale' : route === 'tunnel' ? 'Cloudflare' : null;
		parts.push(`H.264 Video Resolution: ${resolution}`);
		if (tunnel) parts.push(`Tunnel: ${tunnel}`);
		if (videoState === 'on') {
			parts.push(`Frame Rate: ${measuredFps ?? '…'} of ${directFps} fps`);
			if (videoKbps !== null) parts.push(`Bitrate: ${(videoKbps / 1000).toFixed(1)} Mbit/s`);
			if (videoDelayMs !== null && videoDelayMs >= 300) parts.push(`Delay: ${(videoDelayMs / 1000).toFixed(1)} s`);
		} else {
			parts.push(reconnecting ? 'Reconnecting…' : 'Connecting…');
		}
		return parts.join(' · ');
	});
	let canvasEl = $state<HTMLCanvasElement | null>(null);

	$effect(() => {
		void resolution;
		void directFps;
		void bitrate;
		attemptFailures = 0;
		videoGaveUp = false;
	});

	// --- video log (2026-12-03) ------------------------------------------------
	// Each video attempt is posted to the Movement Log (device 'video'): who,
	// which page and route, the settings, and at the end why it stopped, how
	// long, first-frame time, frames drawn, keyframe waits and bytes. The Pi
	// logs the encoder's side of the same stream under the same `client` id.
	const newId = () =>
		(typeof crypto !== 'undefined' && 'randomUUID' in crypto
			? crypto.randomUUID()
			: `${Date.now()}${Math.random()}`
		)
			.replace(/[^A-Za-z0-9]/g, '')
			.slice(0, 16);
	/** One visit to the panel (this mount); groups the attempts across setting changes. */
	const viewId = newId();

	interface Attempt {
		client: string;
		camera: string;
		res: string;
		fps: number;
		kbps: number | null;
		route: string | null;
		startedAt: number;
		firstFrameMs: number | null;
		stats: VideoPlayStats;
		ended: boolean;
	}
	/** Plain variable: read by the pagehide handler, never rendered. */
	let liveAttempt: Attempt | null = null;

	function postVideoLog(body: Record<string, unknown>, beacon = false) {
		const data = JSON.stringify({ view: viewId, page: location.pathname, ...body });
		try {
			if (beacon && navigator.sendBeacon) {
				navigator.sendBeacon('/api/robot-arm/video-log', new Blob([data], { type: 'application/json' }));
				return;
			}
			void fetch('/api/robot-arm/video-log', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: data,
				keepalive: true
			}).catch(() => {});
		} catch {
			// Logging must never break the view.
		}
	}

	function attemptFields(a: Attempt) {
		return { client: a.client, camera: a.camera, res: a.res, fps: a.fps, kbps: a.kbps, route: a.route };
	}

	function endAttempt(a: Attempt, reason: string, error: string | null = null, beacon = false) {
		if (a.ended) return;
		a.ended = true;
		if (liveAttempt === a) liveAttempt = null;
		postVideoLog(
			{
				event: 'view_end',
				...attemptFields(a),
				reason,
				error,
				durationMs: Date.now() - a.startedAt,
				firstFrameMs: a.firstFrameMs,
				framesDrawn: a.stats.framesDrawn,
				keyframeWaits: a.stats.keyframeWaits,
				bytes: a.stats.bytes
			},
			beacon
		);
	}

	$effect(() => {
		const onHide = () => {
			if (liveAttempt) endAttempt(liveAttempt, 'page_closed', null, true);
		};
		window.addEventListener('pagehide', onHide);
		return () => window.removeEventListener('pagehide', onHide);
	});

	$effect(() => {
		const name = selected;
		const active = running;
		const res = resolution;
		const capFps = directFps;
		const kbps = bitrate;
		const ceiling = bitrate ? null : autoCeiling;
		if (!haveRoute || !name || !active || videoGaveUp || !videoSupported()) return;

		const controller = new AbortController();
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let localFailures = 0;
		let current: Attempt | null = null;
		let reason = NO_VIDEO.lost;

		async function attempt() {
			if (cancelled) return;
			const before = untrack(() => cred);
			if (!before) return;
			if (before.expiresAt - Date.now() < 60_000) await refreshToken();
			const c = untrack(() => cred);
			if (cancelled || !c) return;
			videoState = 'trying';
			let rateFrom = { t: Date.now(), bytes: 0 };
			let delayPeak = 0;
			const a: Attempt = {
				client: newId(),
				camera: name,
				res,
				fps: capFps,
				kbps: kbps || null,
				route: untrack(() => route),
				startedAt: Date.now(),
				firstFrameMs: null,
				stats: { framesDrawn: 0, keyframeWaits: 0, bytes: 0 },
				ended: false
			};
			current = a;
			liveAttempt = a;
			postVideoLog({ event: 'view_start', ...attemptFields(a) });
			const useSocket = !socketUnavailable;
			const url =
				(useSocket
					? `${c.origin.replace(/^http/, 'ws')}/cameras/${encodeURIComponent(name)}/video.ws`
					: `${c.origin}/cameras/${encodeURIComponent(name)}/video.h264`) +
				`?token=${encodeURIComponent(c.token)}&res=${res}&fps=${capFps}` +
				(kbps ? `&kbps=${kbps}` : '') +
				(ceiling ? `&ceiling=${ceiling}` : '') +
				`&view=${viewId}&client=${a.client}` +
				(a.route ? `&route=${a.route}` : '');
			try {
				await playH264Stream({
					url,
					fps: capFps,
					signal: controller.signal,
					stats: a.stats,
					canvas: () => canvasEl,
					onFrame: ({ width, height, bytes, delayMs }) => {
						if (cancelled) return;
						if (a.firstFrameMs === null) a.firstFrameMs = Date.now() - a.startedAt;
						if (untrack(() => videoState) !== 'on') {
							videoState = 'on';
							noVideo = null;
							localFailures = 0;
							attemptFailures = 0;
						}
						const ns = untrack(() => naturalSize);
						if (!ns || ns[0] !== width || ns[1] !== height) naturalSize = [width, height];
						noteFrame();
						const now = Date.now();
						delayPeak = Math.max(delayPeak, delayMs);
						if (now - rateFrom.t >= 2000) {
							videoKbps = Math.round(((bytes - rateFrom.bytes) * 8) / (now - rateFrom.t));
							rateFrom = { t: now, bytes };
							videoDelayMs = delayPeak;
							delayPeak = 0;
						}
					}
				});
				if (cancelled) return;
				// The Pi ended the stream (camera reopened, heat guard, paused): try
				// again; a refusal on the next attempt says why.
				localFailures += 1;
				reason = NO_VIDEO.lost;
				endAttempt(a, 'stream_ended');
			} catch (err) {
				if (cancelled) return;
				if (useSocket && err instanceof VideoSocketUnavailable && a.firstFrameMs === null) {
					// Not a failure of the video: go straight to the HTTP route.
					socketUnavailable = true;
					endAttempt(a, 'error', err.message);
					videoState = 'off';
					timer = setTimeout(attempt, 0);
					return;
				}
				localFailures += 1;
				const message = err instanceof Error ? err.message : String(err);
				// A refusal or an unplayable stream will not change in a second:
				// say so now instead of after three tries.
				if (err instanceof VideoRefused) {
					reason = message;
					localFailures = VIDEO_MAX_FAILURES;
				} else if (err instanceof VideoUnsupported) {
					reason = NO_VIDEO.browser;
					localFailures = VIDEO_MAX_FAILURES;
				} else {
					reason = NO_VIDEO.lost;
				}
				endAttempt(a, 'error', message);
			}
			videoState = 'off';
			videoKbps = null;
			videoDelayMs = null;
			attemptFailures = localFailures;
			if (localFailures >= VIDEO_MAX_FAILURES) {
				videoGaveUp = true;
				noVideo = reason;
				postVideoLog({ event: 'view_fallback', ...attemptFields(a), error: reason, failures: localFailures });
				return;
			}
			timer = setTimeout(attempt, 1000 * localFailures);
		}

		attempt();
		return () => {
			cancelled = true;
			controller.abort();
			clearTimeout(timer);
			// Why this attempt stopped, read from the state that changed.
			if (current && !current.ended) {
				const why = untrack(() =>
					!tabVisible
						? 'tab_hidden'
						: collapsed
							? 'panel_hidden'
							: resolution !== res || directFps !== capFps || bitrate !== kbps ||
									(bitrate ? null : autoCeiling) !== ceiling ||
									selected !== name
								? 'settings_changed'
								: 'left_page'
				);
				endAttempt(current, why);
			}
			videoState = 'off';
			videoKbps = null;
			videoDelayMs = null;
		};
	});
</script>

<section
	class="rounded-lg border"
	style="border-color: var(--color-tron-border); background: var(--color-tron-surface)"
>
	<!-- Header: always visible, so a collapsed panel still reports feed health. -->
	<div class="flex items-center justify-between gap-2 px-3 py-2">
		<div class="flex items-center gap-2 min-w-0">
			<svg
				class="h-4 w-4 shrink-0"
				fill="none"
				viewBox="0 0 24 24"
				stroke="currentColor"
				style="color: var(--color-tron-cyan)"
			>
				<path
					stroke-linecap="round"
					stroke-linejoin="round"
					stroke-width="2"
					d="M15 10l4.553-2.276A1 1 0 0121 8.618v6.764a1 1 0 01-1.447.894L15 14M5 18h8a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v8a2 2 0 002 2z"
				/>
			</svg>
			<span
				class="truncate text-[length:var(--status-camera-heading,12px)] font-bold uppercase tracking-wider"
				style="color: var(--color-tron-text-secondary)"
			>
				Arm Camera
			</span>
			{#if reconnecting}
				<span class="h-2 w-2 shrink-0 rounded-full bg-red-500" title="Reconnecting"></span>
			{:else if stale}
				<span class="h-2 w-2 shrink-0 rounded-full bg-amber-500" title="Stale"></span>
			{:else if !collapsed && running && videoState === 'on'}
				<span class="h-2 w-2 shrink-0 rounded-full bg-green-500" title="Live"></span>
			{:else if !collapsed && noVideo}
				<span class="h-2 w-2 shrink-0 rounded-full bg-red-500" title="No Video"></span>
			{:else if !collapsed}
				<span
					class="h-2 w-2 shrink-0 rounded-full"
					style="background: var(--color-tron-text-secondary)"
					title="Paused"
				></span>
			{/if}
		</div>
		<button
			type="button"
			onclick={() => (collapsed = !collapsed)}
			class="min-h-[44px] shrink-0 rounded border px-3 text-[length:var(--status-camera-button,12px)]"
			style="border-color: var(--color-tron-cyan); color: var(--color-tron-cyan)"
			aria-expanded={!collapsed}
		>
			{collapsed ? 'Show' : 'Hide'}
		</button>
	</div>

	{#if !collapsed}
		<div class="px-3 pb-3">
			{#if !armReachable}
				<div
					class="rounded border border-red-500/40 bg-red-500/10 p-3 text-[length:var(--status-camera-text-large,12px)]"
					style="color: var(--color-tron-text)"
				>
					Arm Unreachable
				</div>
			{:else if camerasError}
				<div
					class="rounded border border-red-500/40 bg-red-500/10 p-3 text-[length:var(--status-camera-text-large,12px)]"
					style="color: var(--color-tron-text)"
				>
					Could not list cameras: {camerasError}
				</div>
			{:else if cameras.length === 0}
				<div
					class="rounded border p-3 text-[length:var(--status-camera-text-large,12px)]"
					style="border-color: var(--color-tron-border); color: var(--color-tron-text-secondary)"
				>
					No Cameras Configured
				</div>
			{:else}
				<!-- Viewport -->
				<div
					class="relative overflow-hidden rounded border bg-black"
					style="border-color: var(--color-tron-border); max-width: {viewportMaxWidth}px"
				>
					{#if videoState === 'on'}
						<RotatedFrame width={frameDims[0]} height={frameDims[1]} rotation={cameraRotation.deg}>
							<canvas
								bind:this={canvasEl}
								aria-label="Live video from arm camera {selected}"
								class="block h-full w-full object-fill transition-opacity"
								class:opacity-40={stale}
							></canvas>
						</RotatedFrame>
					{:else}
						<div
							class="flex aspect-[4/3] w-full flex-col items-center justify-center gap-2 px-3 text-center text-[length:var(--status-camera-text-large,12px)]"
							style="color: var(--color-tron-text-secondary)"
						>
							{#if !tabVisible}
								Paused In Background
							{:else if noVideo}
								<span style="color: var(--color-tron-text)">No Video: {noVideo}</span>
								{#if videoSupported()}
									<button
										type="button"
										onclick={retry}
										class="min-h-[36px] rounded border px-3"
										style="border-color: var(--color-tron-cyan); color: var(--color-tron-cyan)"
									>
										Retry
									</button>
								{/if}
							{:else if reconnecting}
								Reconnecting…
							{:else}
								Connecting…
							{/if}
						</div>
					{/if}

					{#if stale}
						<div
							class="absolute inset-x-0 bottom-0 bg-amber-600/80 px-2 py-1 text-center text-[length:var(--status-camera-text,11px)] text-white"
						>
							No new frame for {Math.round((now - (lastFrameAt ?? now)) / 1000)}s
						</div>
					{:else if videoState === 'on' && !running}
						<!-- A frozen frame with no label is indistinguishable from a
						     live one. Always say why it stopped. -->
						<div
							class="absolute inset-x-0 bottom-0 bg-black/70 px-2 py-1 text-center text-[length:var(--status-camera-text,11px)] text-white"
						>
							Paused In Background
						</div>
					{/if}
				</div>

				<!-- Pi-reported error, verbatim -->
				{#if selectedStatus?.error}
					<div class="mt-2 rounded border border-red-500/40 bg-red-500/10 p-2 text-[length:var(--status-camera-message,11px)] text-red-300">
						{selectedStatus.error}
					</div>
				{/if}

				{#if selectedStatus && !selectedStatus.running && frameCount === 0}
					<p class="mt-2 text-[length:var(--status-camera-text,11px)]" style="color: var(--color-tron-text-secondary)">
						{#if selectedStatus.state === 'absent'}
							No Colour Camera Found
						{:else if selectedStatus.state === 'error' && selectedStatus.error}
							Camera worker stopped: {selectedStatus.error}
						{:else}
							Camera Idle{selectedStatus.device ? ` (${selectedStatus.device})` : ''}
						{/if}
					</p>
				{/if}

				<!-- Controls -->
				<div class="mt-2 flex flex-wrap items-center gap-2 text-[length:var(--status-camera-text-large,12px)]">
					{#if cameras.length > 1}
						<select
							bind:value={selected}
							class="rounded border px-2 py-1"
							style="border-color: var(--color-tron-border); background: var(--color-tron-bg); color: var(--color-tron-text)"
							aria-label="Camera"
						>
							{#each cameras as cam (cam.name)}
								<option value={cam.name}>{cam.name}</option>
							{/each}
						</select>
					{:else}
						<span style="color: var(--color-tron-text-secondary)">{selected}</span>
					{/if}

					<select
						bind:value={directFps}
						title="Most frames per second the Pi sends"
						class="rounded border px-2 py-1"
						style="border-color: var(--color-tron-border); background: var(--color-tron-bg); color: var(--color-tron-text)"
						aria-label="Frame rate"
					>
						{#each DIRECT_FPS_OPTIONS as option (option)}
							<option value={option}>{option} fps</option>
						{/each}
					</select>

					<select
						bind:value={size}
						title="How large the picture is drawn"
						class="rounded border px-2 py-1"
						style="border-color: var(--color-tron-border); background: var(--color-tron-bg); color: var(--color-tron-text)"
						aria-label="Size"
					>
						{#each SIZE_KEYS as key (key)}
							<option value={key}>{key}</option>
						{/each}
					</select>

					<select
						bind:value={resolution}
						class="rounded border px-2 py-1"
						style="border-color: var(--color-tron-border); background: var(--color-tron-bg); color: var(--color-tron-text)"
						aria-label="Resolution"
					>
						{#each VIDEO_RESOLUTIONS as option (option)}
							<option value={option}>{option}</option>
						{/each}
					</select>

					<select
						bind:value={bitrate}
						class="rounded border px-2 py-1"
						style="border-color: var(--color-tron-border); background: var(--color-tron-bg); color: var(--color-tron-text)"
						aria-label="Bitrate"
					>
						{#each BITRATE_OPTIONS as option (option)}
							<option value={option}>{option ? `${option / 1000} Mbit/s` : 'Auto Bitrate'}</option>
						{/each}
					</select>

					{#if bitrate === 0}
						<select
							bind:value={autoCeiling}
							class="rounded border px-2 py-1"
							style="border-color: var(--color-tron-border); background: var(--color-tron-bg); color: var(--color-tron-text)"
							aria-label="Auto Ceiling"
						>
							{#each AUTO_CEILING_OPTIONS as option (option)}
								<option value={option}>{`Ceiling ${option / 1000} Mbit/s`}</option>
							{/each}
						</select>
					{/if}

					<!-- View-only: detection and coordinates keep the camera's own orientation. -->
					<span class="inline-flex items-center gap-1">
						<button
							type="button"
							onclick={cameraRotation.left}
							title="Rotate the view 90° left"
							aria-label="Rotate the view 90 degrees left"
							class="rounded border px-2 py-1 transition-colors hover:bg-black/20"
							style="border-color: var(--color-tron-border); color: var(--color-tron-cyan)"
						>
							⟲
						</button>
						<button
							type="button"
							onclick={cameraRotation.right}
							title="Rotate the view 90° right"
							aria-label="Rotate the view 90 degrees right"
							class="rounded border px-2 py-1 transition-colors hover:bg-black/20"
							style="border-color: var(--color-tron-border); color: var(--color-tron-cyan)"
						>
							⟳
						</button>
						{#if cameraRotation.deg !== 0}
							<button
								type="button"
								onclick={cameraRotation.reset}
								title="Back to the camera's own orientation"
								class="rounded px-1 py-1 transition-colors hover:bg-black/20"
								style="color: var(--color-tron-text-secondary)"
							>
								{cameraRotation.deg}°
							</button>
						{/if}
					</span>
				</div>

				<!-- Health strip: real numbers, no reassuring fiction -->
				<div class="mt-2 text-[length:var(--status-camera-text,11px)]" style="color: var(--color-tron-text-secondary)">
					{stripText}
				</div>
			{/if}
		</div>
	{/if}
</section>

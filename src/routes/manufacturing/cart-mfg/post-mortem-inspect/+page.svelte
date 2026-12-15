<script lang="ts">
	/**
	 * Post-Mortem Inspect — inline CV deployment point (POST-MORTEM-INSPECT,
	 * no-state-change variant).
	 *
	 * Runs AFTER a cartridge has been ran. Scan a `completed` cartridge (sticky
	 * context), photograph it (Pi WebRTC station or USB camera), POST /api/cv/capture
	 * at phase 'post_mortem', then poll /api/cv/inspections?imageId= until the deployed
	 * model's verdict lands. The photo is saved to the cartridge's photos[]; the
	 * cartridge status is NOT changed — it stays `completed`. Any model verdict is
	 * advisory only (no scan-gated accept/reject here).
	 * Capture/station plumbing mirrors /reagent-inspect (the proven implementation),
	 * plus a self-paced /snapshot.jpg live view for Pi stations (one frame in
	 * flight, newest frame always wins — see the live-view notes below), with
	 * automatic fallback to the WebRTC feed on agents that lack it.
	 */
	import { onMount, onDestroy } from 'svelte';
	import CvStationTailscaleBanner from '$lib/components/CvStationTailscaleBanner.svelte';
	import { stationLockUrl, watchStationLock } from '$lib/station-device';
	import PhotoAnnotatorModal from '$lib/components/PhotoAnnotatorModal.svelte';
	import StationCameraSettings from '$lib/components/capture/StationCameraSettings.svelte';
	import CvStationRestart from '$lib/components/CvStationRestart.svelte';
	import CvStationRestartPair from '$lib/components/CvStationRestartPair.svelte';

	let { data } = $props();

	// Photo currently open in the highlight annotator (null = closed).
	let annotateUrl = $state<string | null>(null);
	let annotateImageId = $state<string | null>(null);

	// A highlight was burned into the stored photo — repoint the feed row and the
	// open modal at the new (boxed) image.
	function applyHighlightSaved(id: string, url: string) {
		// The old thumbnail shows the un-highlighted photo — fall back to the full one.
		feed = feed.map((r) => (r.imageId === id ? { ...r, imageUrl: url, thumbUrl: null } : r));
		annotateUrl = url;
	}

	const PHASE = 'post_mortem';
	// Only ran carts (`completed`) are photographed here; the status is left as-is.
	// 'linked' is allowed so already-linked carts can still be photographed here.
	const ALLOWED_STATUSES = ['completed', 'linked'];

	// ── Sticky cartridge context ────────────────────────────────────────────
	let cartridgeId = $state<string | null>(null);
	let cartridgeStatus = $state<string | null>(null);
	let scannedAt = $state<number | null>(null);

	// Persistent red reject banner — wrong cartridge / wrong status. Cleared
	// on the next successful scan (unlike the transient flash banner).
	let rejectBanner = $state<string | null>(null);

	// Scanner-wedge buffer (hidden autofocused input)
	let scanInput = $state('');
	let scanInputEl: HTMLInputElement | null = null;
	let refocusInterval: ReturnType<typeof setInterval> | null = null;

	// Lock-in-progress guard — a scanner in sensing mode re-fires the same
	// barcode many times per second; gate to a single lookup at a time.
	let locking = $state(false);

	// ── Camera (local USB path) ─────────────────────────────────────────────
	let videoEl: HTMLVideoElement | null = null;
	// Reactive so the Capture button enables when a (fallback) WebRTC stream lands.
	let stream = $state<MediaStream | null>(null);
	let cameras = $state<MediaDeviceInfo[]>([]);
	let selectedCameraId = $state<string | null>(null);
	let cameraError = $state<string | null>(null);

	// ── Station camera parameters ───────────────────────────────────────────
	// Same protocol /capture uses: the agent answers {cmd: 'get_camera_params'}
	// with {event: 'camera_params', params, known, ranges}, and each change goes
	// back as {cmd: 'set_camera_param'}. The camera lives on the Pi, so this is
	// the only route to it — browser constraints reach a local camera only.
	let cameraParams = $state<Record<string, number>>({});
	let cameraParamsKnown = $state<string[]>([]);
	let cameraParamRanges = $state<Record<string, any>>({});
	const cameraParamThrottle: Record<string, ReturnType<typeof setTimeout>> = {};

	function requestCameraParams() {
		try {
			ws?.send(JSON.stringify({ cmd: 'get_camera_params' }));
		} catch {
			// A dead socket is already surfaced by the station banner.
		}
	}

	function setCameraParam(prop: string, value: number) {
		// Optimistic, so the slider tracks the thumb; the agent's reply corrects it
		// to whatever the camera actually accepted.
		cameraParams = { ...cameraParams, [prop]: value };
		if (cameraParamThrottle[prop]) clearTimeout(cameraParamThrottle[prop]);
		cameraParamThrottle[prop] = setTimeout(() => {
			try {
				ws?.send(JSON.stringify({ cmd: 'set_camera_param', prop, value }));
			} catch {
				// As above.
			}
		}, 100);
	}

	// ── Remote Pi capture station ───────────────────────────────────────────
	let selectedStationId = $state<string | null>(null);
	let ws: WebSocket | null = null;
	let pc: RTCPeerConnection | null = null;
	// Tracked separately so beforeunload + teardown can release the right
	// station even if selectedStationId has already flipped away.
	let lockedStationId: string | null = null;
	let heartbeatInterval: ReturnType<typeof setInterval> | null = null;
	const STATION_HEARTBEAT_MS = 60_000;

	// Persistent "your station went offline" banner (separate from flash).
	let stationDownAt = $state<{ name: string; at: number } | null>(null);

	// ── Self-paced live view + clean snapshots, with WebRTC as the safety net ─
	// The agent's /preview.mjpg pushes a JPEG every 1/fps s and never drops
	// one. JPEG has no inter-frame compression, so a static 720p frame costs
	// the same ~160 KB as a moving one: ~19 Mbit/s at 15 fps, more than Pi
	// Wi-Fi + Tailscale carry to a tablet. The unsent frames queued up in the
	// socket, the Serve proxy and WireGuard (several MB), and a browser cannot
	// skip ahead in a multipart stream — so the view froze, then fast-forwarded
	// through the backlog (progress.txt 2026-10-14). Now the page PULLS: fetch
	// /snapshot.jpg, decode it, show it, then ask for the next one. Exactly one
	// frame is in flight, the next is always the newest, a slow link drops
	// frames instead of queuing them, and lag is bounded at ~one round trip.
	// Single-encoder rule still holds: the Pi must never run VP8 + JPEG at once
	// (dual encode browned out station 3's PSU), so WebRTC is only negotiated
	// AFTER the live view has failed — no first frame within
	// LIVE_FIRST_FRAME_MS, or LIVE_MAX_FAILURES fetches in a row. Older agents
	// without /snapshot.jpg (e.g. station 2) land on WebRTC exactly as before.
	let stationToken = $state<string | null>(null);
	let stationHostname = $state<string | null>(null);
	let mjpegError = $state(false);
	let mjpegWatchdog: ReturnType<typeof setTimeout> | null = null;
	// Object URL of the most recently decoded frame — what the <img> shows.
	let liveSrc = $state<string | null>(null);
	let liveLoopGen = 0; // bumped to stop a running loop
	let liveFrames = 0; // frames shown by the current loop (first-frame watchdog)
	const LIVE_Q = 75; // JPEG quality for the live view (captures use 92)
	const LIVE_MIN_INTERVAL_MS = 50; // ≤20 fps even on a fast link
	const LIVE_FIRST_FRAME_MS = 8000;
	const LIVE_MAX_FAILURES = 8; // consecutive failed fetches before WebRTC
	const WEBRTC_FALLBACK_WAIT_MS = 10_000;
	const mjpegShowing = $derived(!!selectedStationId && !mjpegError && !!stationToken && !!stationHostname);

	function clearMjpegWatchdog() {
		if (mjpegWatchdog) { clearTimeout(mjpegWatchdog); mjpegWatchdog = null; }
	}

	const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

	function stopLiveLoop() {
		liveLoopGen++;
		liveFrames = 0;
		if (liveSrc) { URL.revokeObjectURL(liveSrc); liveSrc = null; }
	}

	// Arm the first-frame watchdog and start pulling frames. A station that
	// neither errors nor paints (stalled proxy, half-open socket) must not
	// leave the operator staring at a blank pane.
	function startLiveLoop(stationId: string) {
		stopLiveLoop();
		clearMjpegWatchdog();
		const gen = liveLoopGen;
		mjpegWatchdog = setTimeout(() => {
			mjpegWatchdog = null;
			if (gen === liveLoopGen && liveFrames === 0 && !mjpegError) {
				fallBackToWebRtc(`no frame within ${LIVE_FIRST_FRAME_MS} ms`);
			}
		}, LIVE_FIRST_FRAME_MS);
		void runLiveLoop(gen, stationId);
	}

	async function runLiveLoop(gen: number, stationId: string) {
		let failures = 0;
		while (gen === liveLoopGen) {
			const t0 = performance.now();
			const blob = await fetchStationSnapshot(stationId, LIVE_Q);
			if (gen !== liveLoopGen) return;
			let shown = false;
			if (blob) {
				const url = URL.createObjectURL(blob);
				// Decode off-screen first so the swap never paints a blank frame.
				const pre = new Image();
				pre.src = url;
				try {
					await pre.decode();
					if (gen !== liveLoopGen) { URL.revokeObjectURL(url); return; }
					const prev = liveSrc;
					liveSrc = url;
					if (prev) URL.revokeObjectURL(prev);
					shown = true;
				} catch {
					URL.revokeObjectURL(url);
				}
			}
			if (shown) {
				failures = 0;
				liveFrames++;
				if (liveFrames === 1) clearMjpegWatchdog();
				const slack = LIVE_MIN_INTERVAL_MS - (performance.now() - t0);
				if (slack > 0) await sleep(slack);
			} else {
				failures++;
				if (failures >= LIVE_MAX_FAILURES) {
					fallBackToWebRtc(`${failures} snapshot fetches failed in a row`);
					return;
				}
				await sleep(Math.min(2000, 250 * failures));
			}
		}
	}

	// Drop the live view for this station and bring the classic WebRTC feed up.
	function fallBackToWebRtc(reason: string) {
		clearMjpegWatchdog();
		stopLiveLoop();
		if (mjpegError) return;
		mjpegError = true;
		console.warn('[post-mortem-inspect] live view fallback:', reason);
		flashBanner('info', 'Fast preview unavailable on this station — using the standard video feed.', 4000);
		startWebRtcIfNeeded();
	}

	// If the WS isn't open yet, the 'hello' handler starts the offer instead.
	function startWebRtcIfNeeded() {
		if (!pc && ws && ws.readyState === WebSocket.OPEN) {
			startWebRtcOffer(ws).catch((e) =>
				flashBanner('err', `WebRTC offer failed: ${e instanceof Error ? e.message : e}`)
			);
		}
	}

	async function waitForStream(ms: number): Promise<boolean> {
		const until = Date.now() + ms;
		while (Date.now() < until) {
			if (stream && videoEl && videoEl.videoWidth > 0) return true;
			await new Promise((r) => setTimeout(r, 250));
		}
		return false;
	}

	// Snapshot auth. Station JWTs live 5 min, and the agent's 401 carries no
	// CORS header — the browser surfaces it as a network error, not a status —
	// so reactive "retry on 401" can't work. Instead keep a snapshot-only token
	// (separate from stationToken, whose change would restart the MJPEG
	// stream), re-mint it before it ages out, and retry once with a fresh one
	// on any failure.
	let snapshotToken: string | null = null;
	let snapshotTokenAt = 0;
	const SNAPSHOT_TOKEN_MAX_AGE_MS = 4 * 60_000;

	// Background renewal: re-mint every 3.5 min while a station's MJPEG view is
	// up, so the token is always under SNAPSHOT_TOKEN_MAX_AGE_MS and a Capture
	// tap never waits on a token round trip. Renewal never touches stationToken,
	// so the live stream is not restarted.
	let snapshotRenewTimer: ReturnType<typeof setInterval> | null = null;
	const SNAPSHOT_TOKEN_RENEW_MS = 3.5 * 60_000;

	function stopSnapshotRenewal() {
		if (snapshotRenewTimer) { clearInterval(snapshotRenewTimer); snapshotRenewTimer = null; }
	}

	function startSnapshotRenewal(stationId: string) {
		stopSnapshotRenewal();
		snapshotRenewTimer = setInterval(() => {
			if (selectedStationId === stationId && mjpegShowing) void mintSnapshotToken(stationId);
		}, SNAPSHOT_TOKEN_RENEW_MS);
	}

	async function mintSnapshotToken(stationId: string): Promise<string | null> {
		try {
			const tokRes = await fetch(`/api/cv/stations/${encodeURIComponent(stationId)}/token`);
			if (!tokRes.ok) return null;
			const fresh = (await tokRes.json())?.token;
			if (!fresh) return null;
			snapshotToken = fresh;
			snapshotTokenAt = Date.now();
			return fresh;
		} catch {
			return null;
		}
	}

	// /snapshot.jpg — a clean camera frame. Returns null on any failure; the
	// caller then falls back to the WebRTC feed. `quality` is the agent's JPEG
	// q (30..95): captures use the default 92, the live view a lighter LIVE_Q.
	const SNAPSHOT_TIMEOUT_MS = 8000;
	async function fetchStationSnapshot(stationId: string, quality = 92): Promise<Blob | null> {
		const hostname = stationHostname;
		if (!hostname) return null;
		const attempt = async (token: string): Promise<Blob | null> => {
			// A hung request must not stall the live loop or a capture forever.
			const ctrl = new AbortController();
			const timer = setTimeout(() => ctrl.abort(), SNAPSHOT_TIMEOUT_MS);
			try {
				const res = await fetch(
					`https://${hostname}/snapshot.jpg?token=${encodeURIComponent(token)}&q=${quality}`,
					{ cache: 'no-store', signal: ctrl.signal }
				);
				if (!res.ok) {
					console.warn('[post-mortem-inspect] snapshot failed: HTTP', res.status);
					return null;
				}
				const blob = await res.blob();
				return blob.size > 0 ? blob : null;
			} catch (e) {
				console.warn('[post-mortem-inspect] snapshot failed:', e);
				return null;
			} finally {
				clearTimeout(timer);
			}
		};

		const fresh = snapshotToken && Date.now() - snapshotTokenAt < SNAPSHOT_TOKEN_MAX_AGE_MS;
		const token = fresh ? snapshotToken : await mintSnapshotToken(stationId);
		if (!token) return null;
		const blob = await attempt(token);
		if (blob) return blob;
		// One retry with a brand-new token (covers expiry and clock skew).
		const retryToken = await mintSnapshotToken(stationId);
		return retryToken ? attempt(retryToken) : null;
	}

	// ── Tablet fullscreen mode ──────────────────────────────────────────────
	// A third layout (desktop → tablet → fullscreen): only the live feed and the
	// Capture button, filling the screen. Entered from a touch-only button. We
	// also ask the browser for real fullscreen (hides Android's address/status
	// bars); leaving it with the back gesture drops the mode via
	// fullscreenchange. If the browser refuses (e.g. iPad Safari), the layout
	// still fills the viewport and a small exit control is shown instead.
	let fullscreen = $state(false);
	let nativeFullscreen = $state(false);

	async function enterFullscreen() {
		fullscreen = true;
		try {
			await document.documentElement.requestFullscreen?.({ navigationUI: 'hide' });
			nativeFullscreen = !!document.fullscreenElement;
		} catch {
			nativeFullscreen = false;
		}
	}

	function exitFullscreen() {
		fullscreen = false;
		if (document.fullscreenElement) document.exitFullscreen?.().catch(() => null);
		nativeFullscreen = false;
	}

	function onFullscreenChange() {
		if (!document.fullscreenElement && nativeFullscreen) {
			// Back gesture / system exit — leave the layout too.
			nativeFullscreen = false;
			fullscreen = false;
		}
	}

	// No page scroll (or rubber-banding) behind the fullscreen layout.
	$effect(() => {
		if (!fullscreen) return;
		const prev = document.body.style.overflow;
		document.body.style.overflow = 'hidden';
		return () => { document.body.style.overflow = prev; };
	});

	// ── Transient status banner ─────────────────────────────────────────────
	let banner = $state<{ kind: 'ok' | 'err' | 'info'; text: string } | null>(null);
	let bannerTimer: ReturnType<typeof setTimeout> | null = null;
	function flashBanner(kind: 'ok' | 'err' | 'info', text: string, ms = 3500) {
		if (bannerTimer) clearTimeout(bannerTimer);
		banner = { kind, text };
		bannerTimer = setTimeout(() => { banner = null; }, ms);
	}

	// ── Verdict state (headline banner for the LATEST capture) ──────────────
	type Defect = string | { type?: string; location?: string; severity?: string };
	type Verdict =
		| { state: 'idle' }
		| { state: 'capturing' }
		| { state: 'polling' }
		| { state: 'pass' | 'fail'; confidence: number | null; modelVersion: string | null; defects: Defect[] }
		| { state: 'pending' }   // 30 s elapsed, inspection exists but not terminal
		| { state: 'error'; message: string }
		| { state: 'no_model' }; // captured, nothing deployed → saved without inference
	let verdict = $state<Verdict>({ state: 'idle' });
	// Shadow A/B result — small caption only, never the operator verdict.
	let shadowNote = $state<string | null>(null);
	// Monotonic token so a stale poll loop (operator captured again) can't
	// overwrite the verdict banner of the newer capture.
	let pollSeq = 0;

	function defectText(d: Defect): string {
		if (typeof d === 'string') return d;
		const parts = [d.type, d.location, d.severity].filter(Boolean);
		return parts.length > 0 ? parts.join(' · ') : JSON.stringify(d);
	}

	// ── Session feed (server-loaded 50 + live prepends) ─────────────────────
	type FeedRow = {
		key: string;                       // inspection id (server rows) or imageId (live rows)
		imageId: string | null;
		cartridgeRecordId: string | null;
		imageUrl: string | null;
		thumbUrl: string | null;           // small preview; null → use imageUrl
		result: 'pass' | 'fail' | null;
		confidenceScore: number | null;
		modelVersion: string | null;
		status: string | null;             // 'running'|'completed'|'failed'|'pending'|'none'|…
		isShadow: boolean;
		triggeredAt: string | number | null;
		operator: string | null;
	};
	let feed = $state<FeedRow[]>(
		(data.recentInspections ?? []).map((r: any): FeedRow => ({
			key: r.id,
			imageId: r.imageId ?? null,
			cartridgeRecordId: r.cartridgeRecordId ?? null,
			imageUrl: r.imageUrl ?? null,
			thumbUrl: r.thumbUrl ?? null,
			result: r.result ?? null,
			confidenceScore: r.confidenceScore ?? null,
			modelVersion: r.modelVersion ?? null,
			status: r.status ?? null,
			isShadow: r.isShadow === true,
			triggeredAt: r.triggeredAt ?? null,
			operator: r.operator ?? null
		}))
	);

	function patchFeedByImage(imageId: string, patch: Partial<FeedRow>) {
		feed = feed.map((r) => (r.imageId === imageId && !r.isShadow ? { ...r, ...patch } : r));
	}

	// Submission lock so Space-spam doesn't fire multiple POSTs in flight
	let submitting = $state(false);

	// ── Helpers ─────────────────────────────────────────────────────────────
	function lastTwelve(id: string | null): string {
		return id ? id.slice(-12) : '—';
	}
	function pct(c: number | null): string {
		return c == null ? '' : `${Math.round(c * 100)}%`;
	}
	function timeLabel(t: string | number | null): string {
		if (t == null) return '—';
		const d = new Date(t);
		return Number.isNaN(d.getTime()) ? '—' : d.toLocaleTimeString();
	}
	// run-inference writes 'completed'; the schema enum says 'complete'.
	// Accept both so the page works against either vintage of data.
	function isDone(s: string | null | undefined): boolean {
		return s === 'completed' || s === 'complete';
	}

	// ── Scan handling ───────────────────────────────────────────────────────
	async function handleScan(rawCode: string) {
		const code = rawCode.trim();
		if (!code) return;
		if (code === cartridgeId) return; // already locked on this cartridge
		if (locking) return;              // lookup already in flight for this burst
		locking = true;

		try {
			const res = await fetch(`/api/cv/lookup-cartridge?code=${encodeURIComponent(code)}`);
			if (!res.ok) {
				const body = await res.json().catch(() => ({}));
				rejectBanner = body.error || `Cartridge ${code} not found in BIMS`;
				cartridgeId = null;
				cartridgeStatus = null;
				return;
			}
			const info = await res.json();
			const status: string | null = info.status ?? null;
			if (!status || !ALLOWED_STATUSES.includes(status)) {
				rejectBanner = `Cartridge ${info.cartridgeRecordId ?? code} has status "${status ?? 'unknown'}" — post-mortem inspect accepts only: ${ALLOWED_STATUSES.join(', ')}.`;
				cartridgeId = null;
				cartridgeStatus = null;
				return;
			}
			rejectBanner = null;
			cartridgeId = info.cartridgeRecordId;
			cartridgeStatus = status;
			scannedAt = Date.now();
			flashBanner('ok', `Locked on ${cartridgeId} (${status}) — press Space to capture`);
		} catch (e) {
			flashBanner('err', e instanceof Error ? e.message : 'Lookup failed');
		} finally {
			locking = false;
		}
	}

	function clearCartridge() {
		cartridgeId = null;
		cartridgeStatus = null;
		scannedAt = null;
		rejectBanner = null;
		scanInput = '';
		scanInputEl?.focus();
	}

	function onScanKeydown(e: KeyboardEvent) {
		if (e.key === 'Enter') {
			e.preventDefault();
			const code = scanInput;
			scanInput = '';
			handleScan(code);
		}
	}

	function refocusScanner() {
		// Keep scanner input always focused so wedge keystrokes land in it —
		// but never steal focus from a real control mid-interaction.
		if (scanInputEl && document.activeElement !== scanInputEl) {
			const active = document.activeElement as HTMLElement;
			if (active?.tagName === 'SELECT' || active?.tagName === 'BUTTON' || active?.tagName === 'INPUT') return;
			scanInputEl.focus();
		}
	}

	// ── USB camera ──────────────────────────────────────────────────────────
	async function refreshCameras() {
		try {
			const devices = await navigator.mediaDevices.enumerateDevices();
			cameras = devices.filter((d) => d.kind === 'videoinput');
			if (!selectedCameraId && cameras.length > 0) selectedCameraId = cameras[0].deviceId;
		} catch (e) {
			cameraError = e instanceof Error ? e.message : String(e);
		}
	}

	async function startCamera() {
		if (stream) stopCamera();
		cameraError = null;
		try {
			const constraints: MediaStreamConstraints = {
				video: selectedCameraId
					? { deviceId: { exact: selectedCameraId }, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } }
					: { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } },
				audio: false
			};
			stream = await navigator.mediaDevices.getUserMedia(constraints);

			// LIZA tuning — production-validated setup for this hardware.
			// Unsupported settings are silently skipped by the `advanced` array.
			const track = stream.getVideoTracks()[0];
			if (track) {
				try {
					await track.applyConstraints({
						advanced: [
							{
								exposureMode: 'manual',
								exposureCompensation: -5,
								focusMode: 'manual',
								whiteBalanceMode: 'manual',
								colorTemperature: 4000,
								brightness: 128,
								contrast: 128,
								saturation: 128,
								sharpness: 128
							} as MediaTrackConstraintSet
						]
					});
				} catch (e) {
					console.warn('[post-mortem-inspect] LIZA tuning applyConstraints skipped:', e);
				}
			}

			if (videoEl) {
				videoEl.srcObject = stream;
				await videoEl.play();
			}
			// After permission granted, labels populate.
			await refreshCameras();
		} catch (e) {
			cameraError = e instanceof Error ? e.message : String(e);
			// Try the next camera if available
			if (cameras.length > 1 && selectedCameraId) {
				const idx = cameras.findIndex((c) => c.deviceId === selectedCameraId);
				const next = cameras[(idx + 1) % cameras.length];
				if (next && next.deviceId !== selectedCameraId) {
					selectedCameraId = next.deviceId;
					await startCamera();
				}
			}
		}
	}

	function stopCamera() {
		if (stream) {
			stream.getTracks().forEach((t) => t.stop());
			stream = null;
		}
		if (videoEl) videoEl.srcObject = null;
	}

	// ── Pi station (lock → token → WS → WebRTC) ─────────────────────────────
	async function onStationChange() {
		teardownStation();
		stationDownAt = null; // operator acknowledged by changing the dropdown
		if (selectedStationId) {
			cameraError = null;
			await connectToStation(selectedStationId);
		} else {
			await startCamera();
		}
	}

	// Newest request wins (see /api/cv/stations/[id]/lock): watch whether this
	// tab still holds the station. When another user or device takes it over
	// (or it's force-released), drop to the local camera and say who took it.
	let stopStationWatch: (() => void) | null = null;

	function startStationWatch(stationId: string, stationName: string) {
		stopStationWatch?.();
		stopStationWatch = watchStationLock(stationId, (holder) => {
			if (selectedStationId !== stationId) return;
			bumpedFromStation(stationName, holder?.username ?? null);
		});
	}

	function bumpedFromStation(stationName: string, byUsername: string | null) {
		lockedStationId = null; // no longer ours to release
		selectedStationId = null;
		teardownStation();
		if (fullscreen) exitFullscreen();
		flashBanner('err', `${stationName} was taken over by ${byUsername ?? 'another session'} — switched to Local.`, 15000);
		void startCamera();
	}

	function teardownStation() {
		if (heartbeatInterval) { clearInterval(heartbeatInterval); heartbeatInterval = null; }
		stopStationWatch?.();
		stopStationWatch = null;
		clearMjpegWatchdog();
		stopLiveLoop();
		stationToken = null;
		stationHostname = null;
		mjpegError = false;
		snapshotToken = null;
		snapshotTokenAt = 0;
		stopSnapshotRenewal();
		if (pc) { try { pc.close(); } catch { /* */ } pc = null; }
		if (ws) { try { ws.close(); } catch { /* */ } ws = null; }
		if (stream) {
			stream.getTracks().forEach((t) => t.stop());
			stream = null;
		}
		if (videoEl) videoEl.srcObject = null;
		if (lockedStationId) {
			const releaseId = lockedStationId;
			lockedStationId = null;
			fetch(stationLockUrl(releaseId), { method: 'DELETE' })
				.catch(() => null);
		}
	}

	async function connectToStation(stationId: string) {
		const station = data.stations.find((s: { _id: string }) => s._id === stationId);
		if (!station) {
			flashBanner('err', `Station ${stationId} not found`);
			selectedStationId = null;
			return;
		}

		// Newest request wins: claiming always succeeds and bumps whoever had it.
		try {
			const lockRes = await fetch(stationLockUrl(stationId), { method: 'POST' });
			if (!lockRes.ok) throw new Error(`HTTP ${lockRes.status}`);
			lockedStationId = stationId;
			const lockBody = await lockRes.json().catch(() => ({}));
			if (lockBody?.tookOverFrom?.username) {
				flashBanner('info', `Took over ${station.name} from ${lockBody.tookOverFrom.username}.`, 5000);
			}
			startStationWatch(stationId, station.name);
		} catch (e) {
			flashBanner('err', `Failed to claim station lock: ${e instanceof Error ? e.message : e}`);
			selectedStationId = null;
			await startCamera();
			return;
		}

		let token: string;
		try {
			const tokRes = await fetch(`/api/cv/stations/${encodeURIComponent(stationId)}/token`);
			if (!tokRes.ok) throw new Error(`HTTP ${tokRes.status}`);
			const tokBody = await tokRes.json();
			token = tokBody.token;
			if (!token) throw new Error('empty token');
			// Starts the live view; WebRTC waits until it has failed.
			mjpegError = false;
			stationToken = token;
			stationHostname = station.hostname;
			snapshotToken = token;
			snapshotTokenAt = Date.now();
			startSnapshotRenewal(stationId);
			startLiveLoop(stationId);
		} catch (e) {
			flashBanner('err', `Failed to fetch station token: ${e instanceof Error ? e.message : e}`);
			selectedStationId = null;
			teardownStation();
			await startCamera();
			return;
		}

		const url = `wss://${station.hostname}/ws?token=${encodeURIComponent(token)}`;
		const sock = new WebSocket(url);
		ws = sock;

		sock.onopen = () => {
			// Heartbeat keeps the BIMS operator-lock alive (5-min server timeout).
			heartbeatInterval = setInterval(() => {
				if (sock.readyState === WebSocket.OPEN) {
					try { sock.send(JSON.stringify({ cmd: 'ping' })); } catch { /* */ }
				}
			}, STATION_HEARTBEAT_MS);
		};

		sock.onerror = () => flashBanner('err', `Station ${station.name}: WebSocket error`);
		sock.onclose = () => {
			if (selectedStationId === stationId) {
				flashBanner('err', `Station ${station.name}: connection closed`);
				stationDownAt = { name: station.name, at: Date.now() };
			}
		};

		sock.onmessage = async (ev) => {
			let msg: any;
			try { msg = JSON.parse(ev.data); } catch { return; }

			if (msg.event === 'camera_params' && msg.params) {
				cameraParams = msg.params;
				cameraParamsKnown = Array.isArray(msg.known) ? msg.known : Object.keys(msg.params);
				cameraParamRanges = msg.ranges && typeof msg.ranges === 'object' ? msg.ranges : {};
				return;
			}

			if (msg.event === 'camera_param_set' && typeof msg.prop === 'string') {
				cameraParams = { ...cameraParams, [msg.prop]: msg.value };
				return;
			}

			if (msg.event === 'hello') {
				// The agent only volunteers these on request.
				requestCameraParams();
				// Single-encoder: negotiate WebRTC only if the MJPEG view already
				// failed; otherwise fallBackToWebRtc() starts it if/when it does.
				if (mjpegError && !pc) {
					try {
						await startWebRtcOffer(sock);
					} catch (e) {
						flashBanner('err', `WebRTC offer failed: ${e instanceof Error ? e.message : e}`);
					}
				}
				return;
			}

			if (msg.event === 'sdp_answer' && pc && msg.sdp) {
				try {
					await pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
				} catch (e) {
					flashBanner('err', `setRemoteDescription failed: ${e instanceof Error ? e.message : e}`);
				}
				return;
			}

			if (msg.event === 'ice_candidate' && pc && msg.candidate) {
				try {
					await pc.addIceCandidate(msg.candidate);
				} catch { /* late candidates are okay to drop */ }
				return;
			}

			// Pi scanner forwards each Enter-terminated read — same sticky-lock
			// path as the local wedge.
			if (msg.event === 'scan' && typeof msg.code === 'string') {
				handleScan(msg.code).catch(() => null);
				return;
			}
		};
	}

	async function startWebRtcOffer(sock: WebSocket) {
		const peer = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
		pc = peer;

		// Receive-only — the Pi sends video, we don't send anything back.
		peer.addTransceiver('video', { direction: 'recvonly' });

		peer.ontrack = (event) => {
			const remoteStream = event.streams[0];
			if (!remoteStream) return;
			stream = remoteStream;
			if (videoEl) {
				videoEl.srcObject = remoteStream;
				videoEl.play().catch(() => null);
			}
		};

		peer.onicecandidate = (event) => {
			if (event.candidate && sock.readyState === WebSocket.OPEN) {
				sock.send(JSON.stringify({ cmd: 'ice_candidate', candidate: event.candidate.toJSON() }));
			}
		};

		const offer = await peer.createOffer();
		await peer.setLocalDescription(offer);
		if (sock.readyState === WebSocket.OPEN) {
			sock.send(JSON.stringify({ cmd: 'sdp_offer', sdp: offer.sdp }));
		}
	}

	// ── Capture timing readout (diagnostics only) ───────────────────────────
	// Splits a capture into: getting the photo (station snapshot or video-feed
	// frame), the network leg (upload + response, i.e. round trip minus server
	// time) and the server's own steps (the endpoint's `timingsMs`).
	type CaptureTiming = {
		source: 'station' | 'feed';
		photoMs: number;
		roundTripMs: number;
		serverMs: number | null;
		steps: Record<string, number> | null;
		totalMs: number;
	};
	let lastTiming = $state<CaptureTiming | null>(null);

	function secs(ms: number): string {
		return `${(ms / 1000).toFixed(2)} s`;
	}

	const timingLong = $derived.by(() => {
		const t = lastTiming;
		if (!t) return '';
		const net = t.serverMs != null ? Math.max(0, t.roundTripMs - t.serverMs) : null;
		const steps = t.steps
			? Object.entries(t.steps)
				.filter(([k, v]) => k !== 'total' && v > 0)
				.map(([k, v]) => `${k} ${secs(v)}`)
				.join(', ')
			: '';
		return [
			`photo ${secs(t.photoMs)} (${t.source === 'station' ? 'station snapshot' : 'video feed'})`,
			net != null ? `network ${secs(net)}` : `upload ${secs(t.roundTripMs)}`,
			t.serverMs != null ? `server ${secs(t.serverMs)}${steps ? ` (${steps})` : ''}` : null,
			`total ${secs(t.totalMs)}`
		].filter(Boolean).join(' · ');
	});

	const timingShort = $derived.by(() => {
		const t = lastTiming;
		if (!t) return '';
		const net = t.serverMs != null ? Math.max(0, t.roundTripMs - t.serverMs) : null;
		return [
			`photo ${secs(t.photoMs)}`,
			net != null ? `net ${secs(net)}` : `upload ${secs(t.roundTripMs)}`,
			t.serverMs != null ? `server ${secs(t.serverMs)}` : null,
			`total ${secs(t.totalMs)}`
		].filter(Boolean).join(' · ');
	});

	// ── Capture → poll → (advisory) verdict ─────────────────────────────────
	// Two modes:
	//   - Desktop / regular tablet layout (unchanged): the button stays locked
	//     until the server has saved the photo.
	//   - Fullscreen (tablets): the button unlocks as soon as the photo is in
	//     hand (and at least CAPTURE_COOLDOWN_MS after the tap, so a double tap
	//     can't take two photos); the upload runs in a background queue — one at
	//     a time, in order, each tied to the cartridge locked when it was taken.
	//     No automatic retries: a lost response could otherwise re-save a photo
	//     the server already has, so a failed upload waits for the operator's
	//     Retry (or Discard).
	const CAPTURE_COOLDOWN_MS = 1000;

	type Shot = { blob: Blob; photoMs: number; source: CaptureTiming['source'] };
	type PendingUpload = {
		id: number;
		shot: Shot;
		cartridgeId: string;
		tStart: number;
		status: 'queued' | 'uploading' | 'failed';
		error?: string;
	};
	let uploads = $state<PendingUpload[]>([]);
	let uploadSeq = 0;
	let uploadWorkerRunning = false;
	const uploadsActive = $derived(uploads.filter((u) => u.status !== 'failed').length);
	const uploadsFailed = $derived(uploads.filter((u) => u.status === 'failed').length);

	// Short-lived fullscreen notices (the normal banners sit behind fullscreen).
	let savedFlash = $state(false);
	let savedFlashTimer: ReturnType<typeof setTimeout> | null = null;
	let captureNotice = $state<string | null>(null);
	let captureNoticeTimer: ReturnType<typeof setTimeout> | null = null;

	function flashSaved() {
		savedFlash = true;
		if (savedFlashTimer) clearTimeout(savedFlashTimer);
		savedFlashTimer = setTimeout(() => { savedFlash = false; }, 1500);
	}

	function showCaptureNotice(text: string) {
		captureNotice = text;
		if (captureNoticeTimer) clearTimeout(captureNoticeTimer);
		captureNoticeTimer = setTimeout(() => { captureNotice = null; }, 5000);
	}

	// Get the photo: the station's clean /snapshot.jpg while the MJPEG view is
	// up, otherwise (or if that fails → WebRTC fallback) a frame of the video feed.
	async function acquirePhoto(tStart: number): Promise<Shot> {
		let blob: Blob | null = null;
		let source: CaptureTiming['source'] = 'feed';

		if (mjpegShowing && selectedStationId) {
			blob = await fetchStationSnapshot(selectedStationId);
			if (blob) source = 'station';
			if (!blob) {
				// Snapshot didn't work on this station — switch to the classic
				// feed and take this same photo from it once it's up.
				fallBackToWebRtc('snapshot unavailable');
				if (!(await waitForStream(WEBRTC_FALLBACK_WAIT_MS))) {
					throw new Error('Station photo failed and the standard video feed did not start — try again');
				}
			}
		}

		if (!blob) {
			if (!videoEl || !stream) throw new Error('Camera not running');
			const canvas = document.createElement('canvas');
			canvas.width = videoEl.videoWidth;
			canvas.height = videoEl.videoHeight;
			const ctx = canvas.getContext('2d');
			if (!ctx) throw new Error('canvas 2d context unavailable');
			ctx.drawImage(videoEl, 0, 0, canvas.width, canvas.height);

			blob = await new Promise<Blob>((resolve, reject) => {
				canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob failed'))), 'image/jpeg', 0.92);
			});
		}

		return { blob, photoMs: performance.now() - tStart, source };
	}

	// POST one photo to /api/cv/capture and record it (timing readout, session
	// feed row, advisory verdict). Throws on any failure.
	async function uploadCapture(shot: Shot, forCartridge: string, tStart: number, seq: number) {
		const form = new FormData();
		form.append('file', shot.blob, 'capture.jpg');
		form.append('cartridgeId', forCartridge);
		form.append('phase', PHASE);

		const tUpload = performance.now();
		const res = await fetch('/api/cv/capture', { method: 'POST', body: form });
		if (!res.ok) {
			const body = await res.json().catch(() => ({}));
			throw new Error(body.error || `HTTP ${res.status}`);
		}
		const result = await res.json();
		const tDone = performance.now();

		const serverSteps: Record<string, number> | null =
			result.timingsMs && typeof result.timingsMs === 'object' ? result.timingsMs : null;
		lastTiming = {
			source: shot.source,
			photoMs: shot.photoMs,
			roundTripMs: tDone - tUpload,
			serverMs: typeof serverSteps?.total === 'number' ? serverSteps.total : null,
			steps: serverSteps,
			totalMs: tDone - tStart
		};
		console.info('[post-mortem-inspect] capture timing:', timingLong, { ...lastTiming, bytes: shot.blob.size });

		// Prepend live row to the session feed; the poll patches it in place.
		const row: FeedRow = {
			key: result.imageId,
			imageId: result.imageId,
			cartridgeRecordId: result.cartridgeRecordId,
			imageUrl: result.imageUrl ?? null,
			thumbUrl: result.thumbnailUrl ?? null,
			result: null,
			confidenceScore: null,
			modelVersion: null,
			status: data.modelDeployed ? 'pending' : 'none',
			isShadow: false,
			triggeredAt: Date.now(),
			operator: data.user.username,
		};
		feed = [row, ...feed];

		if (data.modelDeployed) {
			verdict = { state: 'polling' };
			pollInference(result.imageId, seq).catch(() => null);
		} else {
			verdict = { state: 'no_model' };
		}
		// No-state-change: the cartridge stays `completed` after the photo.
		return result;
	}

	// Background queue worker (fullscreen mode). One upload at a time, oldest
	// first; a failure parks that photo as 'failed' and moves on.
	async function runUploadQueue() {
		if (uploadWorkerRunning) return;
		uploadWorkerRunning = true;
		try {
			for (;;) {
				const next = uploads.find((u) => u.status === 'queued');
				if (!next) break;
				next.status = 'uploading';
				try {
					await uploadCapture(next.shot, next.cartridgeId, next.tStart, ++pollSeq);
					uploads = uploads.filter((u) => u.id !== next.id);
					flashSaved();
				} catch (e) {
					next.status = 'failed';
					next.error = e instanceof Error ? e.message : 'Upload failed';
				}
			}
		} finally {
			uploadWorkerRunning = false;
		}
	}

	function retryFailedUploads() {
		for (const u of uploads) if (u.status === 'failed') { u.status = 'queued'; u.error = undefined; }
		void runUploadQueue();
		scanInputEl?.focus();
	}

	function discardFailedUploads() {
		const n = uploadsFailed;
		if (n === 0) return;
		if (!confirm(`Discard ${n} unsaved photo${n === 1 ? '' : 's'}? ${n === 1 ? 'It' : 'They'} will not be saved to the cartridge.`)) return;
		uploads = uploads.filter((u) => u.status !== 'failed');
		scanInputEl?.focus();
	}

	async function capturePhoto() {
		if (submitting) return;
		if (!cartridgeId) {
			flashBanner('err', 'Scan a cartridge first');
			return;
		}
		// While the MJPEG view is showing there is no WebRTC stream to canvas —
		// the photo comes from the agent's /snapshot.jpg instead.
		if (!mjpegShowing && (!videoEl || !stream)) {
			flashBanner('err', 'Camera not running');
			return;
		}

		submitting = true;
		const background = fullscreen;
		const forCartridge = cartridgeId;
		const mySeq = ++pollSeq;
		const tStart = performance.now();
		if (!background) {
			verdict = { state: 'capturing' };
			shadowNote = null;
		}
		try {
			const shot = await acquirePhoto(tStart);
			if (background) {
				uploads.push({ id: ++uploadSeq, shot, cartridgeId: forCartridge, tStart, status: 'queued' });
				void runUploadQueue();
				const wait = CAPTURE_COOLDOWN_MS - (performance.now() - tStart);
				if (wait > 0) await new Promise((r) => setTimeout(r, wait));
			} else {
				const result = await uploadCapture(shot, forCartridge, tStart, mySeq);
				flashBanner('ok', `Captured ${result.cartridgeImageNumber}`, 1800);
			}
		} catch (e) {
			const message = e instanceof Error ? e.message : 'Capture failed';
			if (!background && pollSeq === mySeq) verdict = { state: 'error', message };
			flashBanner('err', message);
			if (background) showCaptureNotice(message);
		} finally {
			submitting = false;
			// Refocus the scanner input so the next scan still wedges correctly.
			scanInputEl?.focus();
		}
	}

	// Poll /api/cv/inspections every 2 s for up to 30 s. The production
	// (non-shadow) inspection drives the verdict banner; a completed shadow
	// inspection only sets the small caption.
	const POLL_INTERVAL_MS = 2000;
	const MAX_POLL_MS = 30_000;
	async function pollInference(imageId: string, mySeq: number) {
		const startedAt = Date.now();
		let sawAny = false;
		while (Date.now() - startedAt < MAX_POLL_MS) {
			await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
			try {
				const res = await fetch(`/api/cv/inspections?imageId=${encodeURIComponent(imageId)}&limit=10`);
				if (!res.ok) continue;
				const body = await res.json();
				const inspections: any[] = body?.data ?? [];
				if (inspections.length > 0) sawAny = true;

				const shadow = inspections.find((i: any) => i.isShadow === true);
				if (shadow && isDone(shadow.status) && pollSeq === mySeq) {
					shadowNote = `Shadow model v${shadow.modelVersion ?? '?'}: ${String(shadow.result ?? '?').toUpperCase()}${shadow.confidenceScore != null ? ` (${Math.round(shadow.confidenceScore * 100)}%)` : ''}`;
				}

				const prod = inspections.find((i: any) => i.isShadow !== true);
				if (!prod) continue;

				if (isDone(prod.status)) {
					const confidence = typeof prod.confidenceScore === 'number' ? prod.confidenceScore : null;
					if (pollSeq === mySeq) {
						verdict = {
							state: prod.result === 'fail' ? 'fail' : 'pass',
							confidence,
							modelVersion: prod.modelVersion ?? null,
							defects: Array.isArray(prod.defects) ? prod.defects : []
						};
					}
					patchFeedByImage(imageId, {
						result: prod.result ?? null,
						confidenceScore: confidence,
						modelVersion: prod.modelVersion ?? null,
						status: prod.status
					});
					return;
				}
				if (prod.status === 'failed') {
					if (pollSeq === mySeq) {
						verdict = { state: 'error', message: prod.errorMessage ?? 'Inference failed' };
					}
					patchFeedByImage(imageId, { status: 'failed', modelVersion: prod.modelVersion ?? null });
					return;
				}
				// still queued/running — keep polling
			} catch { /* network blip — keep polling */ }
		}
		// Timed out (30 s) — inference pending; the feed row stays 'pending'.
		if (pollSeq === mySeq) verdict = sawAny ? { state: 'pending' } : (data.modelDeployed ? { state: 'pending' } : { state: 'no_model' });
	}

	// ── Keyboard: Space = capture ───────────────────────────────────────────
	function onGlobalKeydown(e: KeyboardEvent) {
		if (e.key !== ' ') return;
		const target = e.target as HTMLElement;
		// Space on a real focused control must scroll-suppress but not trigger
		// the workflow; the hidden scanner-wedge input is the exception.
		if (target !== scanInputEl &&
			(target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')) {
			e.preventDefault();
			return;
		}
		e.preventDefault();
		capturePhoto();
	}

	function onBeforeUnload(e: BeforeUnloadEvent) {
		// Photos still waiting to upload (fullscreen background queue) would be
		// lost — ask the browser to confirm, and keep the station lock in case
		// the operator stays on the page.
		if (uploads.length > 0) {
			e.preventDefault();
			e.returnValue = '';
			return;
		}
		if (lockedStationId) {
			// keepalive lets the DELETE finish after the page unloads.
			fetch(stationLockUrl(lockedStationId), {
				method: 'DELETE',
				keepalive: true
			}).catch(() => null);
		}
	}

	onMount(() => {
		(async () => {
			await refreshCameras();
			await startCamera();
			scanInputEl?.focus();
		})();
		refocusInterval = setInterval(refocusScanner, 500);
		if (typeof window !== 'undefined') {
			window.addEventListener('beforeunload', onBeforeUnload);
			document.addEventListener('fullscreenchange', onFullscreenChange);
		}
	});

	onDestroy(() => {
		// Svelte 5 invokes onDestroy during SSR teardown — guard window access.
		if (typeof window !== 'undefined') {
			window.removeEventListener('beforeunload', onBeforeUnload);
			document.removeEventListener('fullscreenchange', onFullscreenChange);
			if (document.fullscreenElement) document.exitFullscreen?.().catch(() => null);
		}
		teardownStation();
		stopCamera();
		if (bannerTimer) clearTimeout(bannerTimer);
		if (savedFlashTimer) clearTimeout(savedFlashTimer);
		if (captureNoticeTimer) clearTimeout(captureNoticeTimer);
		if (refocusInterval) clearInterval(refocusInterval);
	});
</script>

<svelte:window onkeydown={onGlobalKeydown} />

<PhotoAnnotatorModal
	url={annotateUrl}
	imageId={annotateImageId}
	onsaved={(u) => applyHighlightSaved(annotateImageId ?? '', u)}
	onclose={() => { annotateUrl = null; annotateImageId = null; }}
/>

<div class="min-h-screen bg-[var(--color-tron-bg-primary)] p-4 sm:p-6">
	<CvStationTailscaleBanner warnings={data.tailscaleWarnings} />
	<div class="mx-auto max-w-6xl space-y-4">
		<header class="flex items-center justify-between">
			<div>
				<h1 class="text-2xl font-bold text-[var(--color-tron-cyan)]">Post-Mortem Inspect</h1>
				<p class="text-xs text-[var(--color-tron-text-secondary)] [@media(pointer:coarse)]:hidden">
					Scan each cartridge that has been ran, press Space to photograph it, and the deployed model's PASS/FAIL verdict appears below. The photo is saved to the cartridge — its status stays <span class="font-mono">completed</span> (post-mortem photos don't change cartridge state).
				</p>
			</div>
			<div class="flex items-center gap-3">
				<div class="text-xs text-[var(--color-tron-text-secondary)]">
					Operator: <span class="text-[var(--color-tron-cyan)]">{data.user.username}</span>
				</div>
				<!-- Tablet-only: enter the feed + Capture fullscreen layout. -->
				<button
					type="button"
					onclick={enterFullscreen}
					class="hidden rounded border border-[var(--color-tron-cyan)] px-3 py-2 text-sm font-semibold text-[var(--color-tron-cyan)] [@media(pointer:coarse)]:inline-flex"
				>
					⛶ Fullscreen
				</button>
			</div>
		</header>

		<!-- Deployment status: yellow notice when nothing is deployed at post_mortem.
		     Desktop shows it here; touch devices show it below the camera settings. -->
		{#snippet deploymentStatus()}
		{#if !data.modelDeployed}
			<div class="rounded border border-[var(--color-tron-yellow,#facc15)] bg-[rgba(250,204,21,0.08)] p-3 text-sm text-[var(--color-tron-yellow,#facc15)]">
				<span class="font-semibold">No model is deployed at the post_mortem phase — captures will save without inference.</span>
				<span class="ml-2 text-[var(--color-tron-text-secondary)]">Promote a model and add "post_mortem" to deployAtPhases under <a href="/cv/projects" class="text-[var(--color-tron-cyan)] hover:underline">/cv/projects</a> → Deployment.</span>
			</div>
		{:else}
			<div class="rounded border border-[var(--color-tron-green,#39ff14)] bg-[rgba(57,255,20,0.05)] p-2 text-xs">
				<span class="text-[var(--color-tron-green,#39ff14)]">✓ Inference active</span>
				<span class="text-[var(--color-tron-text-secondary)]"> at phase </span>
				<span class="font-mono text-[var(--color-tron-cyan)]">post_mortem</span>
				<span class="text-[var(--color-tron-text-secondary)]"> — </span>
				{#each data.deployedProjects as p, i (p.id)}
					{#if i > 0}, {/if}
					<a href={`/cv/projects/${p.id}`} class="text-[var(--color-tron-cyan)] hover:underline">{p.name}</a>
					<span class="font-mono text-[10px] text-[var(--color-tron-text-secondary)]">v{p.version}</span>
				{/each}
			</div>
		{/if}
		{/snippet}
		<div class="[@media(pointer:coarse)]:hidden">{@render deploymentStatus()}</div>

		<!-- Persistent reject banner: cartridge missing or wrong status -->
		{#if rejectBanner}
			<div class="rounded border border-[var(--color-tron-red,#ff3366)] bg-[rgba(255,51,102,0.1)] p-3 text-sm text-[var(--color-tron-red,#ff3366)]">
				<span class="font-semibold">✕ Rejected:</span> {rejectBanner}
			</div>
		{/if}

		<!-- Transient banner -->
		{#if banner}
			<div class="rounded border p-3 text-sm
				{banner.kind === 'ok' ? 'border-[var(--color-tron-green,#39ff14)] bg-[rgba(57,255,20,0.08)] text-[var(--color-tron-green,#39ff14)]' : ''}
				{banner.kind === 'err' ? 'border-[var(--color-tron-red,#ff3366)] bg-[rgba(255,51,102,0.08)] text-[var(--color-tron-red,#ff3366)]' : ''}
				{banner.kind === 'info' ? 'border-[var(--color-tron-cyan)] bg-[rgba(0,255,255,0.08)] text-[var(--color-tron-cyan)]' : ''}">
				{banner.text}
			</div>
		{/if}

		<!-- Station-down banner — persistent until the dropdown changes -->
		{#if stationDownAt}
			<div class="rounded border border-[var(--color-tron-yellow,#facc15)] bg-[rgba(250,204,21,0.08)] p-3 text-sm text-[var(--color-tron-yellow,#facc15)]">
				<span class="font-semibold">Station {stationDownAt.name} went offline at {new Date(stationDownAt.at).toLocaleTimeString()}.</span>
				<span class="ml-2 text-[var(--color-tron-text-secondary)]">Pick another station from the dropdown, or wait for this one to come back online.</span>
			</div>
		{/if}

		<!-- Context bar + video + action bar. On touch devices (tablets) this becomes
		     a grid: a narrow vertical Capture bar (1/16 of the screen width) left of
		     the video, with the context bar spanning below. Desktop keeps DOM order. -->
		<!-- Fullscreen mode swaps this wrapper for a black, viewport-filling grid:
		     Capture bar | feed (top-aligned) over a compact cartridge strip | a
		     second Capture bar. The regular context bar is hidden. -->
		<div class={fullscreen
			? 'fixed inset-0 z-[60] grid grid-cols-[6.25vw_minmax(0,1fr)_6.25vw] grid-rows-[minmax(0,1fr)_auto] gap-2 bg-black p-2'
			: 'space-y-4 [@media(pointer:coarse)]:grid [@media(pointer:coarse)]:grid-cols-[6.25vw_1fr] [@media(pointer:coarse)]:gap-4 [@media(pointer:coarse)]:space-y-0'}>
		<!-- Context bar: sticky cartridge + station + camera -->
		<div class="rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-4 [@media(pointer:coarse)]:col-span-2 [@media(pointer:coarse)]:row-start-2 {fullscreen ? 'hidden' : ''}">
			<div class="flex flex-wrap items-center gap-4">
				<div class="min-w-[200px] flex-1">
					<div class="text-xs uppercase text-[var(--color-tron-text-secondary)]">Cartridge</div>
					{#if cartridgeId}
						<div class="font-mono text-lg text-[var(--color-tron-green,#39ff14)] [@media(pointer:coarse)]:text-xs">🟢 {cartridgeId}</div>
						<div class="text-xs text-[var(--color-tron-text-secondary)]">
							{cartridgeStatus ?? 'unknown'}{#if scannedAt} · scanned {new Date(scannedAt).toLocaleTimeString()}{/if}
						</div>
						<button
							type="button"
							onclick={clearCartridge}
							class="mt-1 rounded border border-[var(--color-tron-border)] px-2 py-0.5 text-[10px] uppercase text-[var(--color-tron-text-secondary)] hover:border-[var(--color-tron-cyan)] hover:text-[var(--color-tron-cyan)]"
						>
							Release
						</button>
					{:else}
						<div class="font-mono text-lg text-[var(--color-tron-red,#ff3366)]">⚠ Scan to start</div>
						<div class="text-xs text-[var(--color-tron-text-secondary)]">Accepts: {ALLOWED_STATUSES.join(' · ')}</div>
					{/if}
				</div>
				{#if data.canRestartStations}
					<CvStationRestart stations={data.stations} />
				{/if}
				<div>
					<label for="station-sel" class="block text-xs uppercase text-[var(--color-tron-text-secondary)]">Station</label>
					<select id="station-sel" bind:value={selectedStationId} onchange={() => onStationChange()} class="tron-input">
						<option value={null}>(Local)</option>
						{#each data.stations as s (s._id)}
							{@const badge = s.status === 'online' ? '🟢' : s.status === 'degraded' ? '🟡' : '🔴'}
							{@const heldByOther = s.currentOperator && s.currentOperator._id && s.currentOperator._id !== data.user._id}
							{@const offline = s.status !== 'online' && s.status !== 'degraded'}
							{@const disabled = offline}
							<option value={s._id} {disabled}>
								{badge}
								{s.name}
								{#if offline}(offline){/if}
								{#if heldByOther}(in use by {s.currentOperator.username}){/if}
							</option>
						{/each}
					</select>
				</div>
				<div class="[@media(pointer:coarse)]:hidden">
					<label for="cam-sel" class="block text-xs uppercase text-[var(--color-tron-text-secondary)]">Camera</label>
					<select id="cam-sel" bind:value={selectedCameraId} onchange={() => startCamera()} class="tron-input" disabled={!!selectedStationId}>
						{#each cameras as c (c.deviceId)}
							<option value={c.deviceId}>{c.label || `Camera ${c.deviceId.slice(0, 6)}`}</option>
						{/each}
					</select>
				</div>
			</div>
		</div>

		<!-- Video pane -->
		<div class={fullscreen
			? 'col-start-2 row-start-1 flex min-h-0 flex-col bg-black'
			: 'rounded-lg border border-[var(--color-tron-border)] bg-black p-2 [@media(pointer:coarse)]:col-start-2 [@media(pointer:coarse)]:row-start-1'}>
			{#if cameraError}
				<div class="flex aspect-video items-center justify-center text-[var(--color-tron-red,#ff3366)]">
					{cameraError}
				</div>
			{:else}
				{#if mjpegShowing}
					<!-- Self-paced live view (one /snapshot.jpg in flight at a time). The
					     <video> below stays mounted but hidden; it takes over (WebRTC) if
					     this never gets a frame or keeps failing. -->
					{#if liveSrc}
						<img
							src={liveSrc}
							alt="Live station preview"
							class={fullscreen ? 'aspect-video max-h-full min-h-0 w-full object-contain object-top' : 'aspect-video w-full rounded object-contain'}
						/>
					{:else}
						<div class="{fullscreen ? 'aspect-video max-h-full min-h-0 w-full' : 'aspect-video w-full rounded'} flex items-center justify-center text-sm text-gray-400">
							Connecting to station camera…
						</div>
					{/if}
				{/if}
				<!-- svelte-ignore a11y_media_has_caption -->
				<video bind:this={videoEl} class="{fullscreen ? 'aspect-video max-h-full min-h-0 w-full object-contain object-top' : 'aspect-video w-full rounded'} {mjpegShowing ? 'hidden' : ''}" playsinline autoplay muted></video>
			{/if}
			{#if fullscreen && data.canRestartStations}
				<!-- The black band under the feed: the two hold-to-restart squares
				     together in the middle, away from the Capture bars, as tall as the band. -->
				<div class="min-h-0 flex-1">
					<CvStationRestartPair stations={data.stations} />
				</div>
			{/if}
		</div>

		<!-- Action bar. On touch devices (tablets) the button is a full-height
		     vertical bar left of the video showing only the camera emoji (no
		     keyboard, so no "(Space)"), and the scan hint is hidden. -->
		<div class="flex items-center justify-between gap-3 [@media(pointer:coarse)]:col-start-1 [@media(pointer:coarse)]:row-start-1 [@media(pointer:coarse)]:items-stretch {fullscreen ? 'col-start-1 row-span-2 row-start-1 items-stretch' : ''}">
			<button
				type="button"
				onclick={() => capturePhoto()}
				disabled={submitting || (!stream && !mjpegShowing) || !cartridgeId}
				aria-label="Capture"
				class="rounded bg-[var(--color-tron-cyan)] px-6 py-3 text-lg font-bold text-[var(--color-tron-bg-primary)] disabled:opacity-40 [@media(pointer:coarse)]:w-full [@media(pointer:coarse)]:px-0 [@media(pointer:coarse)]:text-3xl"
			>
				<span class="[@media(pointer:coarse)]:hidden">{submitting ? 'Capturing…' : '📷 Capture (Space)'}</span>
				<span class="hidden [@media(pointer:coarse)]:inline {submitting ? 'animate-pulse' : ''}">📷</span>
			</button>
			{#if !cartridgeId}
				<div class="text-xs text-[var(--color-tron-text-secondary)] [@media(pointer:coarse)]:hidden">Scan a cartridge to enable capture</div>
			{/if}
		</div>
		{#if fullscreen}
			<!-- Second Capture bar on the right edge — either thumb can reach one. -->
			<button
				type="button"
				onclick={() => capturePhoto()}
				disabled={submitting || (!stream && !mjpegShowing) || !cartridgeId}
				aria-label="Capture"
				class="col-start-3 row-span-2 row-start-1 rounded bg-[var(--color-tron-cyan)] text-3xl font-bold text-[var(--color-tron-bg-primary)] disabled:opacity-40"
			>
				<span class={submitting ? 'animate-pulse' : ''}>📷</span>
			</button>

			<!-- Compact cartridge strip under the feed: same content as the
			     context bar's Cartridge block, laid out on one line. -->
			<div class="col-start-2 row-start-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] px-3 py-1.5">
				<span class="text-[10px] uppercase text-[var(--color-tron-text-secondary)]">Cartridge</span>
				{#if cartridgeId}
					<span class="font-mono text-sm text-[var(--color-tron-green,#39ff14)]">🟢 {cartridgeId}</span>
					<span class="text-xs text-[var(--color-tron-text-secondary)]">
						{cartridgeStatus ?? 'unknown'}{#if scannedAt} · scanned {new Date(scannedAt).toLocaleTimeString()}{/if}
					</span>
					<button
						type="button"
						onclick={clearCartridge}
						class="ml-auto rounded border border-[var(--color-tron-border)] px-2 py-0.5 text-[10px] uppercase text-[var(--color-tron-text-secondary)]"
					>
						Release
					</button>
				{:else}
					<span class="font-mono text-sm text-[var(--color-tron-red,#ff3366)]">⚠ Scan to start</span>
					<span class="text-xs text-[var(--color-tron-text-secondary)]">Accepts: {ALLOWED_STATUSES.join(' · ')}</span>
				{/if}
				{#if rejectBanner}
					<!-- The normal red reject banner is behind this layout. -->
					<span class="w-full text-xs text-[var(--color-tron-red,#ff3366)]">✕ {rejectBanner}</span>
				{/if}
			</div>
		{/if}
		{#if fullscreen && !nativeFullscreen}
			<!-- Only when the browser refused real fullscreen (no back-gesture exit). -->
			<button
				type="button"
				onclick={exitFullscreen}
				aria-label="Exit fullscreen"
				class="absolute left-[calc(6.25vw+1rem)] top-3 rounded-full bg-black/60 px-3 py-1 text-sm text-white"
			>
				✕
			</button>
		{/if}
		{#if fullscreen && (uploadsActive > 0 || uploadsFailed > 0 || savedFlash || captureNotice)}
			<!-- Background-upload status (fullscreen): top-centre of the feed. -->
			<div class="absolute left-1/2 top-3 flex -translate-x-1/2 items-center gap-2 rounded bg-black/70 px-3 py-1 text-xs text-white">
				{#if uploadsFailed > 0}
					<span class="text-[var(--color-tron-red,#ff3366)]">⚠ {uploadsFailed} photo{uploadsFailed === 1 ? '' : 's'} not saved</span>
					<button type="button" onclick={retryFailedUploads} class="rounded border border-white/40 px-2 py-0.5">Retry</button>
					<button type="button" onclick={discardFailedUploads} class="rounded border border-white/40 px-2 py-0.5">Discard</button>
				{/if}
				{#if uploadsActive > 0}
					<span class="animate-pulse text-[var(--color-tron-cyan)]">⬆ Saving{uploadsActive > 1 ? ` ${uploadsActive}` : ''}…</span>
				{:else if savedFlash && uploadsFailed === 0}
					<span class="text-[var(--color-tron-green,#39ff14)]">✓ Saved</span>
				{/if}
				{#if captureNotice}
					<span class="text-[var(--color-tron-red,#ff3366)]">✕ {captureNotice}</span>
				{/if}
			</div>
		{/if}
		{#if fullscreen && lastTiming}
			<!-- Capture timing (diagnostics): top-right corner of the feed. -->
			<div class="pointer-events-none absolute right-[calc(6.25vw+1rem)] top-3 rounded bg-black/60 px-2 py-0.5 font-mono text-[10px] text-white/80">
				{timingShort}
			</div>
		{/if}
		</div>

		<!-- Capture timing (diagnostics) for the desktop / regular tablet layouts. -->
		{#if lastTiming && !fullscreen}
			<div class="font-mono text-[11px] text-[var(--color-tron-text-secondary)]">
				Last capture: {timingLong}
			</div>
		{/if}

		<!-- Station camera tuning. Only for a Pi station: the camera is on the
		     Pi, so this is the only route to it. -->
		{#if selectedStationId}
			<StationCameraSettings
				params={cameraParams}
				ranges={cameraParamRanges}
				known={cameraParamsKnown}
				onSet={setCameraParam}
				onRefresh={requestCameraParams}
			/>
		{/if}
		<div class="hidden [@media(pointer:coarse)]:block">{@render deploymentStatus()}</div>

		<!-- Verdict banner — the headline result for the LATEST capture (advisory only) -->
		{#if verdict.state !== 'idle'}
			<div class="rounded-lg border p-4
				{verdict.state === 'pass' ? 'border-[var(--color-tron-green,#39ff14)] bg-[rgba(57,255,20,0.08)]' : ''}
				{verdict.state === 'fail' || verdict.state === 'error' ? 'border-[var(--color-tron-red,#ff3366)] bg-[rgba(255,51,102,0.08)]' : ''}
				{verdict.state === 'pending' ? 'border-[var(--color-tron-yellow,#facc15)] bg-[rgba(250,204,21,0.06)]' : ''}
				{verdict.state === 'polling' || verdict.state === 'capturing' ? 'border-[var(--color-tron-cyan)] bg-[rgba(0,255,255,0.05)]' : ''}
				{verdict.state === 'no_model' ? 'border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)]' : ''}">
				{#if verdict.state === 'capturing'}
					<div class="animate-pulse text-lg font-bold text-[var(--color-tron-cyan)]">Uploading capture…</div>
				{:else if verdict.state === 'polling'}
					<div class="animate-pulse text-lg font-bold text-[var(--color-tron-cyan)]">Running inference…</div>
				{:else if verdict.state === 'pass'}
					<div class="flex flex-wrap items-baseline gap-3">
						<span class="text-2xl font-black text-[var(--color-tron-green,#39ff14)]">✓ PASS</span>
						{#if verdict.confidence != null}<span class="font-mono text-sm text-[var(--color-tron-green,#39ff14)]">{pct(verdict.confidence)} confidence</span>{/if}
						{#if verdict.modelVersion}<span class="font-mono text-xs text-[var(--color-tron-text-secondary)]">model v{verdict.modelVersion}</span>{/if}
					</div>
				{:else if verdict.state === 'fail'}
					<div class="flex flex-wrap items-baseline gap-3">
						<span class="text-2xl font-black text-[var(--color-tron-red,#ff3366)]">✕ FAIL</span>
						{#if verdict.confidence != null}<span class="font-mono text-sm text-[var(--color-tron-red,#ff3366)]">{pct(verdict.confidence)} confidence</span>{/if}
						{#if verdict.modelVersion}<span class="font-mono text-xs text-[var(--color-tron-text-secondary)]">model v{verdict.modelVersion}</span>{/if}
					</div>
					{#if verdict.defects.length > 0}
						<ul class="mt-2 list-inside list-disc text-sm text-[var(--color-tron-red,#ff3366)]">
							{#each verdict.defects as d, i (i)}
								<li>{defectText(d)}</li>
							{/each}
						</ul>
					{/if}
				{:else if verdict.state === 'pending'}
					<div class="text-lg font-bold text-[var(--color-tron-yellow,#facc15)]">Inference pending…</div>
					<div class="text-xs text-[var(--color-tron-text-secondary)]">No verdict within 30 s — the capture is saved and the result will land in the feed when the worker finishes.</div>
				{:else if verdict.state === 'error'}
					<div class="text-lg font-bold text-[var(--color-tron-red,#ff3366)]">Inference failed</div>
					<div class="text-xs text-[var(--color-tron-text-secondary)]">{verdict.message}</div>
				{:else if verdict.state === 'no_model'}
					<div class="text-lg font-bold text-[var(--color-tron-text-secondary)]">Captured — saved without inference</div>
					<div class="text-xs text-[var(--color-tron-text-secondary)]">No model is deployed at post_mortem.</div>
				{/if}
				{#if shadowNote}
					<div class="mt-2 text-[11px] text-[var(--color-tron-text-secondary)]">{shadowNote}</div>
				{/if}
			</div>
		{/if}

		<!-- Hidden scanner-wedge input — autofocused; refocuses every 500ms -->
		<input
			bind:this={scanInputEl}
			bind:value={scanInput}
			onkeydown={onScanKeydown}
			type="text"
			autocomplete="off"
			inputmode="none"
			class="sr-only"
			aria-hidden="true"
			tabindex="-1"
		/>

		<!-- Session feed: server-loaded 50 recent post_mortem inspections + live prepends.
		     Not rendered in fullscreen (it's behind the fullscreen layout), so a
		     tablet doesn't load or decode photos it never shows. -->
		{#if !fullscreen}
		<div>
			<h3 class="mb-2 text-sm font-semibold uppercase text-[var(--color-tron-text-secondary)]">Recent post_mortem inspections</h3>
			{#if feed.length === 0}
				<div class="rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-4 text-sm text-[var(--color-tron-text-secondary)]">
					No inspections yet — scan a cartridge and capture to start.
				</div>
			{:else}
				<div class="overflow-x-auto rounded-lg border border-[var(--color-tron-border)]">
					<table class="w-full text-left text-sm">
						<thead class="bg-[var(--color-tron-bg-secondary)] text-xs uppercase text-[var(--color-tron-text-secondary)]">
							<tr>
								<th class="px-3 py-2">Photo</th>
								<th class="px-3 py-2">Cartridge</th>
								<th class="px-3 py-2">Verdict</th>
								<th class="px-3 py-2">Confidence</th>
								<th class="px-3 py-2">Model</th>
								<th class="px-3 py-2">Operator</th>
								<th class="px-3 py-2">Time</th>
							</tr>
						</thead>
						<tbody>
							{#each feed as row (row.key)}
								<tr class="border-t border-[var(--color-tron-border)] bg-[var(--color-tron-bg-primary)]">
									<td class="px-3 py-2">
										{#if row.imageUrl}
											<button
												type="button"
												onclick={() => { annotateUrl = row.imageUrl; annotateImageId = row.imageId; }}
												title="Open photo to highlight"
												class="block rounded ring-offset-1 ring-offset-[var(--color-tron-bg-primary)] transition-shadow hover:ring-2 hover:ring-[var(--color-tron-yellow,#facc15)]"
											>
												<img src={row.thumbUrl ?? row.imageUrl} alt={row.cartridgeRecordId ?? 'capture'} class="h-12 w-12 cursor-pointer rounded object-cover" loading="lazy" decoding="async" />
											</button>
										{:else}
											<div class="flex h-12 w-12 items-center justify-center rounded bg-[var(--color-tron-bg-tertiary)] text-[10px] text-[var(--color-tron-text-secondary)]">—</div>
										{/if}
									</td>
									<td class="px-3 py-2 font-mono text-xs text-[var(--color-tron-cyan)]" title={row.cartridgeRecordId ?? ''}>
										{lastTwelve(row.cartridgeRecordId)}
									</td>
									<td class="px-3 py-2">
										{#if isDone(row.status) && row.result === 'pass'}
											<span class="inline-block rounded bg-[var(--color-tron-green,#39ff14)] px-1.5 py-0.5 text-[10px] font-bold text-black">PASS</span>
										{:else if isDone(row.status) && row.result === 'fail'}
											<span class="inline-block rounded bg-[var(--color-tron-red,#ff3366)] px-1.5 py-0.5 text-[10px] font-bold text-white">FAIL</span>
										{:else if row.status === 'failed'}
											<span class="inline-block rounded bg-[var(--color-tron-red,#ff3366)] px-1.5 py-0.5 text-[10px] text-white">ERR</span>
										{:else if row.status === 'none'}
											<span class="inline-block rounded bg-[var(--color-tron-bg-tertiary)] px-1.5 py-0.5 text-[10px] text-[var(--color-tron-text-secondary)]">no model</span>
										{:else if row.status === 'pending' || row.status === 'running' || row.status === 'processing'}
											<span class="inline-block animate-pulse rounded bg-[rgba(0,255,255,0.15)] px-1.5 py-0.5 text-[10px] text-[var(--color-tron-cyan)]">Inferring…</span>
										{:else}
											<span class="inline-block rounded bg-[var(--color-tron-bg-tertiary)] px-1.5 py-0.5 text-[10px] text-[var(--color-tron-text-secondary)]">{row.status ?? '—'}</span>
										{/if}
										{#if row.isShadow}
											<span class="ml-1 text-[10px] italic text-[var(--color-tron-text-secondary)]">shadow</span>
										{/if}
									</td>
									<td class="px-3 py-2 font-mono text-xs text-[var(--color-tron-text-secondary)]">{pct(row.confidenceScore) || '—'}</td>
									<td class="px-3 py-2 font-mono text-xs text-[var(--color-tron-text-secondary)]">{row.modelVersion ? `v${row.modelVersion}` : '—'}</td>
									<td class="px-3 py-2 text-xs text-[var(--color-tron-text-secondary)]">{row.operator ?? '—'}</td>
									<td class="px-3 py-2 text-xs text-[var(--color-tron-text-secondary)]">{timeLabel(row.triggeredAt)}</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
			{/if}
		</div>
		{/if}
	</div>
</div>

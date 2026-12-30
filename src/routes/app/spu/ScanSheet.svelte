<script lang="ts">
	/**
	 * The rear camera in a bottom sheet, reading one QR label. The camera runs
	 * only while this is mounted: closing the sheet or leaving the page stops it.
	 * Same reading as /app/scan: the browser's BarcodeDetector where it exists,
	 * jsQR otherwise (iOS Safari), loaded only when the camera opens.
	 */
	import { onMount } from 'svelte';

	let { onScan, onClose }: { onScan: (code: string) => void; onClose: () => void } = $props();

	let video: HTMLVideoElement | undefined = $state();
	let cameraOn = $state(false);
	let cameraError = $state('');

	let stream: MediaStream | null = null;
	let detector: { detect: (source: HTMLVideoElement) => Promise<{ rawValue?: string }[]> } | null = null;
	let jsQR: typeof import('jsqr').default | null = null;
	let scanTimer: ReturnType<typeof setInterval> | null = null;
	let decoding = false;
	let done = false;
	let canvas: HTMLCanvasElement | null = null;

	function found(raw: string) {
		const code = raw.trim();
		if (done || !code) return;
		done = true;
		stopCamera();
		navigator.vibrate?.(60);
		onScan(code);
	}

	async function decode() {
		if (done || decoding || !video || video.readyState < 2 || !video.videoWidth) return;
		decoding = true;
		try {
			if (detector) {
				const hits = await detector.detect(video);
				if (hits[0]?.rawValue) found(String(hits[0].rawValue));
			} else if (jsQR) {
				// Scaled down so each pass is quick.
				canvas ??= document.createElement('canvas');
				const scale = Math.min(1, 900 / Math.max(video.videoWidth, video.videoHeight));
				canvas.width = Math.round(video.videoWidth * scale);
				canvas.height = Math.round(video.videoHeight * scale);
				const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
				ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
				const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
				const hit = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
				if (hit?.data) found(hit.data);
			}
		} catch {
			/* a frame that could not be read: the next one will be */
		} finally {
			decoding = false;
		}
	}

	async function loadReader(): Promise<boolean> {
		const BD = (window as any).BarcodeDetector;
		if (BD) {
			try {
				detector = new BD();
				return true;
			} catch {
				detector = null;
			}
		}
		try {
			jsQR = (await import('jsqr')).default;
			return true;
		} catch {
			return false;
		}
	}

	async function startCamera() {
		cameraError = '';
		if (!navigator.mediaDevices?.getUserMedia) {
			cameraError = 'This Browser Cannot Open A Camera. Type The UDI Instead.';
			return;
		}
		try {
			const opened = await navigator.mediaDevices.getUserMedia({
				audio: false,
				video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } }
			});
			// Closed while the permission prompt was up.
			if (done || !video) {
				opened.getTracks().forEach((t) => t.stop());
				return;
			}
			stream = opened;
			video.srcObject = stream;
			await video.play();
			if (!(await loadReader())) {
				stopCamera();
				cameraError = 'Scanner Did Not Load. Type The UDI Instead.';
				return;
			}
			if (done) return stopCamera();
			cameraOn = true;
			scanTimer = setInterval(decode, 180);
		} catch (err) {
			stopCamera();
			const name = err instanceof DOMException ? err.name : '';
			cameraError =
				name === 'NotAllowedError' || name === 'SecurityError'
					? 'Camera Blocked. Allow The Camera For This Site, Or Type The UDI.'
					: 'No Camera Found. Type The UDI Instead.';
		}
	}

	function stopCamera() {
		if (scanTimer) clearInterval(scanTimer);
		scanTimer = null;
		stream?.getTracks().forEach((t) => t.stop());
		stream = null;
		if (video) video.srcObject = null;
		cameraOn = false;
	}

	onMount(() => {
		void startCamera();
		// iOS freezes the camera of a page in the background; let go of it instead.
		const hidden = () => {
			if (document.hidden && !done) onClose();
		};
		document.addEventListener('visibilitychange', hidden);
		return () => {
			done = true;
			document.removeEventListener('visibilitychange', hidden);
			stopCamera();
		};
	});
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div class="app-sheet-backdrop" onclick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
	<div class="app-sheet flex flex-col gap-3" role="dialog" aria-modal="true" aria-label="Scan SPU Barcode">
		<h2 class="font-bold">Scan SPU Barcode</h2>
		<div class="camera">
			<!-- svelte-ignore a11y_media_has_caption -->
			<video bind:this={video} playsinline muted></video>
			{#if !cameraOn && !cameraError}
				<span class="app-muted">Opening Camera</span>
			{/if}
		</div>
		{#if cameraError}
			<p class="app-msg error" role="alert">{cameraError}</p>
		{/if}
		<button type="button" class="app-btn" onclick={onClose}>Cancel</button>
	</div>
</div>

<style>
	.camera {
		position: relative;
		display: flex;
		align-items: center;
		justify-content: center;
		aspect-ratio: 4 / 3;
		overflow: hidden;
		background: #000;
		border: 1px solid var(--color-tron-border);
		border-radius: 0.6rem;
	}
	.camera video {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		object-fit: cover;
	}
	.camera span {
		position: relative;
	}
</style>

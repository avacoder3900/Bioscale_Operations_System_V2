<script lang="ts">
	/**
	 * Phone Scanner, phone side. The camera reads a barcode and sends it to the
	 * computer this person has open with Phone Scanner on; the computer types it
	 * into the scan box that has the cursor. On a ROG session it can also send a
	 * photo of the order paperwork to be read into that session.
	 *
	 * Pairing: scanning the Pair Phone QR code a computer tab shows ties this
	 * phone to that tab. Every scan then goes to that tab only, until Unpair or
	 * until another tab's code is scanned. The pairing is kept on the phone.
	 */
	import { onMount } from 'svelte';
	import { deserialize } from '$app/forms';
	import { goto } from '$app/navigation';
	import jsQR from 'jsqr';

	type Listener = { path: string; title: string; field: string } | null;
	let { data }: { data: { listener: Listener; pair: string } } = $props();

	const PAIR_KEY = 'bims.phoneScanner.pairedTab';
	// What a computer's Pair Phone QR code holds: a link to this page naming its tab.
	const PAIR_LINK = /\/app\/scan\?pair=([A-Za-z0-9]{6,64})(?![A-Za-z0-9])/;

	let listener = $state<Listener>(data.listener);
	/** The computer tab this phone is paired with, or '' when it sends to whichever tab listens. */
	let pairedTab = $state('');
	let video: HTMLVideoElement | undefined = $state();
	let cameraOn = $state(false);
	let cameraError = $state('');
	let typed = $state('');
	let msg = $state<{ ok: boolean; text: string } | null>(null);
	let sentCodes = $state<string[]>([]);
	let photoBusy = $state(false);

	let stream: MediaStream | null = null;
	let detector: any = null;
	let scanTimer: ReturnType<typeof setInterval> | null = null;
	let decoding = false;
	const canvas = typeof document !== 'undefined' ? document.createElement('canvas') : null;
	// One label held in front of the camera is one scan, not thirty.
	const seenAt = new Map<string, number>();
	const REPEAT_MS = 4000;

	const rogSession = $derived(listener && /^\/parts\/accession\/sessions\/(test\/)?session\/[^/]+$/.test(listener.path) ? listener.path : '');

	async function refreshListener() {
		try {
			const res = await fetch(`/api/phone-scan?phone=1${pairedTab ? `&tab=${pairedTab}` : ''}`);
			if (res.ok) listener = (await res.json()).listener;
		} catch { /* offline for a moment */ }
	}

	const post = (body: Record<string, unknown>) =>
		fetch('/api/phone-scan', {
			method: 'POST', headers: { 'content-type': 'application/json' },
			body: JSON.stringify(pairedTab ? { ...body, tab: pairedTab } : body)
		});

	/** Tie this phone to one computer tab. The tab must be listening, so a stale code pairs with nothing. */
	async function pairWith(tab: string) {
		try {
			const res = await fetch('/api/phone-scan', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'pair', tab }) });
			const r = await res.json();
			if (!r.sent) {
				msg = { ok: false, text: '⚠ Not Paired. That Computer Is Not Listening. Turn On Phone Scanner There And Scan The Code Again.' };
				navigator.vibrate?.([80, 60, 80]);
				return;
			}
			pairedTab = tab;
			listener = r.listener ?? null;
			try {
				localStorage.setItem(PAIR_KEY, tab);
			} catch { /* private mode: paired until this page is closed */ }
			msg = { ok: true, text: `Paired With ${listener?.title || listener?.path || 'The Computer'}` };
			navigator.vibrate?.(60);
		} catch {
			msg = { ok: false, text: '⚠ Not Paired. No Connection.' };
		}
	}

	function unpair() {
		pairedTab = '';
		try {
			localStorage.removeItem(PAIR_KEY);
		} catch { /* private mode */ }
		msg = { ok: true, text: 'Unpaired' };
		void refreshListener();
	}

	async function sendCode(raw: string) {
		const code = raw.trim();
		if (!code) return;
		try {
			const res = await post({ code });
			const r = await res.json();
			listener = r.listener ?? null;
			if (r.sent) {
				sentCodes = [code, ...sentCodes].slice(0, 5);
				msg = { ok: true, text: `Sent ${code}` };
				navigator.vibrate?.(60);
			} else {
				msg = { ok: false, text: pairedTab
					? '⚠ Paired Computer Not Listening. Turn On Phone Scanner There, Or Unpair.'
					: '⚠ No Computer Listening. Turn On Phone Scanner On The Computer.' };
				navigator.vibrate?.([80, 60, 80]);
			}
		} catch {
			msg = { ok: false, text: '⚠ Not Sent. No Connection.' };
		}
	}

	function found(code: string) {
		const now = Date.now();
		if (now - (seenAt.get(code) ?? 0) < REPEAT_MS) return;
		seenAt.set(code, now);
		// A computer's Pair Phone code pairs this phone; it is never typed into a scan box.
		const pair = PAIR_LINK.exec(code);
		if (pair) return void pairWith(pair[1]);
		void sendCode(code);
	}

	async function decode() {
		if (decoding || !video || video.readyState < 2 || !video.videoWidth) return;
		decoding = true;
		try {
			if (detector) {
				const hits = await detector.detect(video);
				if (hits[0]?.rawValue) found(String(hits[0].rawValue));
			} else if (canvas) {
				// QR only: every BIMS sticker is a QR code. Scaled down so each pass is quick.
				const scale = Math.min(1, 900 / Math.max(video.videoWidth, video.videoHeight));
				canvas.width = Math.round(video.videoWidth * scale);
				canvas.height = Math.round(video.videoHeight * scale);
				const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
				ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
				const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
				const hit = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
				if (hit?.data) found(hit.data);
			}
		} catch { /* a frame that could not be read: the next one will be */ } finally {
			decoding = false;
		}
	}

	async function startCamera() {
		cameraError = '';
		if (!navigator.mediaDevices?.getUserMedia) {
			cameraError = 'This Browser Cannot Open A Camera';
			return;
		}
		try {
			stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } } });
			if (!video) return stopCamera();
			video.srcObject = stream;
			await video.play();
			cameraOn = true;
			const BD = (window as any).BarcodeDetector;
			if (BD && !detector) {
				try {
					detector = new BD();
				} catch { detector = null; }
			}
			scanTimer = setInterval(decode, 180);
		} catch (err) {
			const name = err instanceof DOMException ? err.name : '';
			cameraError = name === 'NotAllowedError' ? 'Camera Blocked. Allow The Camera For This Site.' : 'No Camera Found';
		}
	}

	function stopCamera() {
		if (scanTimer) clearInterval(scanTimer);
		scanTimer = null;
		stream?.getTracks().forEach((t) => t.stop());
		stream = null;
		cameraOn = false;
	}

	// The server takes about 4 MB per request, so photos are scaled first.
	async function shrink(file: File): Promise<File> {
		if (!file.type.startsWith('image/')) return file;
		try {
			const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
			const scale = Math.min(1, 2600 / Math.max(bitmap.width, bitmap.height));
			const c = document.createElement('canvas');
			c.width = Math.round(bitmap.width * scale);
			c.height = Math.round(bitmap.height * scale);
			c.getContext('2d')!.drawImage(bitmap, 0, 0, c.width, c.height);
			bitmap.close();
			const blob = await new Promise<Blob | null>((resolve) => c.toBlob(resolve, 'image/jpeg', 0.85));
			if (!blob || blob.size >= file.size) return file;
			return new File([blob], file.name.replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg' });
		} catch {
			return file;
		}
	}

	async function sendPaperwork(input: HTMLInputElement) {
		const file = input.files?.[0];
		input.value = '';
		const path = rogSession;
		if (!file || !path) return;
		photoBusy = true;
		msg = { ok: true, text: 'Reading Paperwork' };
		// The computer shows a progress bar from the start and the result at the end.
		const tell = (note: 'start' | 'end', result?: { ok: boolean; text: string; poId?: string }) =>
			post({ kind: 'photo', note, code: result ? JSON.stringify({ ...result, text: result.text.slice(0, 300) }) : '' }).catch(() => {});
		let outcome = { ok: false, text: 'Not Sent. No Connection.' } as { ok: boolean; text: string; poId?: string };
		void tell('start');
		try {
			const body = new FormData();
			body.append('kind', 'po');
			body.append('file', await shrink(file));
			const res = await fetch(`${path}?/readPo`, { method: 'POST', body, headers: { 'x-sveltekit-action': 'true' } });
			const result = deserialize(await res.text());
			if (result.type === 'success') {
				outcome = { ok: true, text: String((result.data as any)?.message ?? 'Read'), poId: (result.data as any)?.poId };
			} else {
				outcome = { ok: false, text: result.type === 'failure' ? String((result.data as any)?.error ?? 'Could Not Read The Paperwork') : 'Could Not Read The Paperwork' };
			}
		} catch {
			// outcome stays Not Sent
		} finally {
			msg = { ok: outcome.ok, text: outcome.ok ? outcome.text : `⚠ ${outcome.text}` };
			await tell('end', outcome);
			photoBusy = false;
		}
	}

	onMount(() => {
		try {
			const kept = localStorage.getItem(PAIR_KEY) ?? '';
			if (/^[A-Za-z0-9]{6,64}$/.test(kept)) pairedTab = kept;
		} catch { /* private mode */ }
		if (data.pair) {
			// Opened from a Pair Phone code by the phone's own camera. The link is
			// cleared so a later reload does not pair with that tab again.
			void pairWith(data.pair).then(() => goto('/app/scan', { replaceState: true, keepFocus: true, noScroll: true }));
		} else if (pairedTab) {
			void refreshListener();
		}
		void startCamera();
		const poll = setInterval(refreshListener, 2500);
		return () => {
			clearInterval(poll);
			stopCamera();
		};
	});
</script>

<div class="scan-page">
	<div class="app-row" class:live={listener}>
		{#if listener}
			<span>
				<span class="app-muted">{pairedTab ? 'Paired With' : 'Sending To'}</span><br />
				<strong>{listener.title || listener.path}</strong>{#if listener.field}<br /><span class="field">{listener.field}</span>{/if}
			</span>
		{:else}
			<span class="none">⚠ {pairedTab ? 'Paired Computer Not Listening' : 'No Computer Listening'}</span>
		{/if}
		{#if pairedTab}
			<button type="button" class="app-btn unpair" onclick={unpair}>Unpair</button>
		{/if}
	</div>
	{#if !pairedTab}
		<div class="app-muted hint">To Send To One Computer Only, Press Pair Phone There And Scan Its Code.</div>
	{/if}

	<div class="camera">
		<!-- svelte-ignore a11y_media_has_caption -->
		<video bind:this={video} playsinline muted></video>
		{#if !cameraOn}
			<button type="button" class="app-btn app-btn-primary" onclick={startCamera}>Start Camera</button>
		{/if}
	</div>
	{#if cameraError}<div class="app-msg error">{cameraError}</div>{/if}
	{#if msg}<div class="app-msg" class:error={!msg.ok}>{msg.text}</div>{/if}

	<form class="typed" onsubmit={(e) => { e.preventDefault(); const c = typed; typed = ''; void sendCode(c); }}>
		<input class="app-input" bind:value={typed} placeholder="Type A Barcode" autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="Type A Barcode" />
		<button type="submit" class="app-btn">Send</button>
	</form>

	{#if rogSession}
		<label class="app-btn app-btn-primary photo" class:busy={photoBusy}>
			{photoBusy ? 'Reading Paperwork' : 'Take PO Photo'}
			<input type="file" accept="image/*" capture="environment" hidden disabled={photoBusy} onchange={(e) => sendPaperwork(e.currentTarget)} />
		</label>
	{/if}

	{#if sentCodes.length}
		<ul class="sent">
			{#each sentCodes as c, i (i)}
				<li>{c}</li>
			{/each}
		</ul>
	{/if}
</div>

<style>
	.scan-page {
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
	}
	.live {
		border-color: var(--color-tron-cyan);
	}
	.field {
		color: var(--color-tron-cyan);
		font-size: 0.9rem;
	}
	.none {
		color: var(--color-tron-yellow, #facc15);
		font-weight: 700;
	}
	.unpair {
		flex: none;
	}
	.hint {
		font-size: 0.8rem;
	}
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
	.camera button {
		position: relative;
	}
	.typed {
		display: flex;
		gap: 0.5rem;
	}
	.photo {
		width: 100%;
	}
	.photo.busy {
		opacity: 0.6;
	}
	.sent {
		margin: 0;
		padding: 0;
		list-style: none;
		font-family: ui-monospace, monospace;
		font-size: 0.8rem;
		color: var(--color-tron-text-secondary);
		word-break: break-all;
	}
</style>

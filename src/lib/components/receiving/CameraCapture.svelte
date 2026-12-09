<script lang="ts">
	/**
	 * In-page camera. A file input with `capture` only opens a camera on phones
	 * and tablets; on a laptop or desktop it is just a file picker. This opens the
	 * device camera in the page on anything that has one, and hands back a JPEG.
	 */
	import { onDestroy } from 'svelte';
	import { TronButton } from '$lib/components/ui';

	interface Props {
		label: string;
		onCapture: (file: File) => void | Promise<void>;
		class?: string;
	}
	let { label, onCapture, class: className = '' }: Props = $props();

	let open = $state(false);
	let errorText = $state('');
	let ready = $state(false);
	let cameras = $state<MediaDeviceInfo[]>([]);
	let cameraIndex = $state(0);
	let video: HTMLVideoElement | undefined = $state();
	let stream: MediaStream | null = null;

	function stop() {
		stream?.getTracks().forEach((t) => t.stop());
		stream = null;
		ready = false;
	}

	async function start(deviceId?: string) {
		stop();
		errorText = '';
		if (!navigator.mediaDevices?.getUserMedia) {
			errorText = 'This browser cannot open a camera. Use Upload Photo Or PDF.';
			return;
		}
		try {
			stream = await navigator.mediaDevices.getUserMedia({
				audio: false,
				video: deviceId
					? { deviceId: { exact: deviceId }, width: { ideal: 3840 }, height: { ideal: 2160 } }
					: { facingMode: { ideal: 'environment' }, width: { ideal: 3840 }, height: { ideal: 2160 } }
			});
			if (!open) return stop(); // closed while the permission prompt was up
			if (video) {
				video.srcObject = stream;
				await video.play();
				ready = true;
			}
			// Camera names are only listed once permission has been given.
			const all = await navigator.mediaDevices.enumerateDevices();
			cameras = all.filter((d) => d.kind === 'videoinput');
			const active = stream.getVideoTracks()[0]?.getSettings().deviceId;
			const at = cameras.findIndex((c) => c.deviceId === active);
			if (at >= 0) cameraIndex = at;
		} catch (err) {
			const name = err instanceof DOMException ? err.name : '';
			errorText = name === 'NotAllowedError'
				? 'Camera access was blocked. Allow the camera for this site in the browser, or use Upload Photo Or PDF.'
				: name === 'NotFoundError' || name === 'OverconstrainedError'
					? 'No camera found on this device. Use Upload Photo Or PDF.'
					: name === 'NotReadableError'
						? 'The camera is in use by another app. Close it and try again.'
						: 'The camera could not be opened. Use Upload Photo Or PDF.';
		}
	}

	async function show() {
		open = true;
		await start();
	}

	function close() {
		open = false;
		stop();
	}

	async function switchCamera() {
		if (cameras.length < 2) return;
		cameraIndex = (cameraIndex + 1) % cameras.length;
		await start(cameras[cameraIndex].deviceId);
	}

	async function capture() {
		if (!video || !ready) return;
		const canvas = document.createElement('canvas');
		canvas.width = video.videoWidth;
		canvas.height = video.videoHeight;
		canvas.getContext('2d')!.drawImage(video, 0, 0);
		const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9));
		if (!blob) {
			errorText = 'The photo could not be taken. Try again.';
			return;
		}
		const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
		close();
		await onCapture(new File([blob], `photo-${stamp}.jpg`, { type: 'image/jpeg' }));
	}

	onDestroy(stop);
</script>

<TronButton variant="primary" class="min-h-[48px] px-6 text-base {className}" onclick={show}>{label}</TronButton>

{#if open}
	<div class="fixed inset-0 z-50 flex flex-col bg-black/95 p-3 sm:p-6" role="dialog" aria-modal="true" aria-label={label}>
		<div class="flex min-h-0 flex-1 items-center justify-center">
			<!-- svelte-ignore a11y_media_has_caption -->
			<video bind:this={video} playsinline muted class="max-h-full max-w-full rounded {ready ? '' : 'hidden'}"></video>
			{#if errorText}
				<p class="max-w-md text-center text-base text-red-300">{errorText}</p>
			{:else if !ready}
				<p class="text-base text-[var(--color-tron-cyan)]" role="status">Opening Camera</p>
			{/if}
		</div>
		<div class="mt-3 flex flex-wrap items-center justify-center gap-3">
			<TronButton variant="primary" class="min-h-[56px] px-10 text-lg" disabled={!ready} onclick={capture}>Capture</TronButton>
			{#if cameras.length > 1}
				<TronButton class="min-h-[56px] px-6 text-base" onclick={switchCamera}>Switch Camera</TronButton>
			{/if}
			<TronButton class="min-h-[56px] px-6 text-base" onclick={close}>Cancel</TronButton>
		</div>
	</div>
{/if}

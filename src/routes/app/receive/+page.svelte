<script lang="ts">
	// Hub PRD 20: photograph delivery paperwork into a ROG receiving session.
	import { onDestroy } from 'svelte';
	import { deserialize } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import {
		PHOTO_KINDS, PHOTO_KIND_LABELS, READABLE_KINDS, MAX_PHOTOS, MAX_EDGE_PX, JPEG_QUALITY, fitWithin,
		type PhotoKind
	} from '$lib/receive/photo';

	type Po = { id: string; poNumber: string; supplierName: string };
	type Session = { id: string; sessionNumber: string; openedBy: string; openedAt: string | null; pos: Po[] };
	type Photo = { id: number; url: string; blob: Blob; kind: PhotoKind; status: 'uploading' | 'saved' | 'retry'; error: string; key: string };

	let { data }: { data: { test: boolean; base: string; reader: boolean; sessions: Session[]; suppliers: string[] } } = $props();

	// svelte-ignore state_referenced_locally
	let sessionId = $state(data.sessions[0]?.id ?? '');
	let photos = $state<Photo[]>([]);
	// 'read', 'new' or the id of a PO already in the session.
	// svelte-ignore state_referenced_locally
	let target = $state(data.reader ? 'read' : 'new');
	let poNumber = $state('');
	let supplierName = $state('');
	let busy = $state<'' | 'start' | 'save'>('');
	let message = $state<{ text: string; error: boolean } | null>(null);
	let saved = $state<{ message: string; href: string } | null>(null);

	let nextId = 1;
	let pumping = false;
	// Bumped by New Capture, so an upload still in flight cannot land in the next capture.
	let round = 0;

	const session = $derived(data.sessions.find((s) => s.id === sessionId) ?? null);
	const savedCount = $derived(photos.filter((p) => p.status === 'saved').length);
	const uploading = $derived(photos.some((p) => p.status === 'uploading'));
	const canRead = $derived(photos.some((p) => p.status === 'saved' && READABLE_KINDS.includes(p.kind)));
	const canSave = $derived(!!session && savedCount > 0 && !uploading && !busy
		&& (target === 'read' ? canRead : target === 'new' ? !!poNumber.trim() && !!supplierName.trim() : true));

	$effect(() => {
		// The chosen PO must belong to the chosen session.
		if (target !== 'read' && target !== 'new' && !session?.pos.some((p) => p.id === target)) target = data.reader ? 'read' : 'new';
	});

	async function downsize(file: File): Promise<Blob> {
		const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
		const size = fitWithin(bitmap.width, bitmap.height, MAX_EDGE_PX);
		const canvas = document.createElement('canvas');
		canvas.width = size.width;
		canvas.height = size.height;
		canvas.getContext('2d')!.drawImage(bitmap, 0, 0, size.width, size.height);
		bitmap.close();
		const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', JPEG_QUALITY));
		if (!blob) throw new Error('no image');
		return blob;
	}

	async function take(input: HTMLInputElement) {
		const files = [...(input.files ?? [])];
		input.value = '';
		message = null;
		for (const file of files) {
			if (photos.length >= MAX_PHOTOS) {
				message = { text: `At most ${MAX_PHOTOS} photos at a time`, error: true };
				break;
			}
			try {
				const blob = await downsize(file);
				photos.push({ id: nextId++, url: URL.createObjectURL(blob), blob, kind: 'packing_slip', status: 'uploading', error: '', key: '' });
			} catch {
				message = { text: 'This photo could not be opened. Take it again.', error: true };
			}
		}
		void pump();
	}

	// One worker sends the photos in the order they were taken.
	async function pump() {
		if (pumping) return;
		pumping = true;
		const mine = round;
		try {
			for (;;) {
				const photo = photos.find((p) => p.status === 'uploading');
				if (!photo || mine !== round) break;
				const body = new FormData();
				body.set('sessionId', sessionId);
				body.set('file', new File([photo.blob], `photo-${photo.id}.jpg`, { type: 'image/jpeg' }));
				let key = '';
				let error = '';
				try {
					const res = await fetch('/app/receive/photo', { method: 'POST', body });
					const out = await res.json().catch(() => ({}));
					if (res.ok && out.photo?.key) key = out.photo.key;
					else error = out.error ?? out.message ?? `Not Saved (${res.status})`;
				} catch {
					error = 'No Connection';
				}
				if (mine !== round) break;
				const at = photos.find((p) => p.id === photo.id);
				if (at) {
					at.key = key;
					at.error = error;
					at.status = key ? 'saved' : 'retry';
				}
			}
		} finally {
			pumping = false;
		}
	}

	function retry(photo: Photo) {
		photo.status = 'uploading';
		photo.error = '';
		void pump();
	}

	function remove(photo: Photo) {
		URL.revokeObjectURL(photo.url);
		photos = photos.filter((p) => p.id !== photo.id);
	}

	async function post(action: string, body: FormData): Promise<Record<string, any> | null> {
		try {
			const res = await fetch(`?/${action}`, { method: 'POST', body, headers: { 'x-sveltekit-action': 'true' } });
			const result = deserialize(await res.text());
			if (result.type === 'success') return (result.data ?? {}) as Record<string, any>;
			if (result.type === 'failure') message = { text: String(result.data?.error ?? 'Not Saved'), error: true };
			else if (result.type === 'error') message = { text: result.error?.message ?? `Not Saved (${res.status})`, error: true };
			return null;
		} catch {
			message = { text: 'No connection. Nothing was saved.', error: true };
			return null;
		}
	}

	async function startSession() {
		busy = 'start';
		message = null;
		const out = await post('start', new FormData());
		if (out?.started) {
			await invalidateAll();
			sessionId = out.started;
		}
		busy = '';
	}

	async function save() {
		if (!canSave || !session) return;
		busy = 'save';
		message = null;
		const body = new FormData();
		body.set('sessionId', session.id);
		body.set('photos', JSON.stringify(photos.filter((p) => p.status === 'saved').map((p) => ({ key: p.key, kind: p.kind }))));
		body.set('mode', target === 'read' || target === 'new' ? target : 'po');
		if (target === 'new') {
			body.set('poNumber', poNumber.trim());
			body.set('supplierName', supplierName.trim());
		} else if (target !== 'read') {
			body.set('poId', target);
		}
		const out = await post('save', body);
		if (out?.saved) {
			saved = { message: String(out.message ?? ''), href: `${data.base}/session/${out.sessionId}` };
			await invalidateAll();
		}
		busy = '';
	}

	function newCapture() {
		round++;
		for (const p of photos) URL.revokeObjectURL(p.url);
		photos = [];
		poNumber = '';
		supplierName = '';
		target = data.reader ? 'read' : 'new';
		saved = null;
		message = null;
	}

	onDestroy(() => {
		for (const p of photos) URL.revokeObjectURL(p.url);
	});

	const STATUS: Record<Photo['status'], string> = { uploading: 'Uploading', saved: 'Saved', retry: 'Retry' };
</script>

<div class="flex flex-col gap-3">
	<h1 class="text-lg font-bold text-[var(--color-tron-text-primary)]">Receive</h1>

	{#if data.test}
		<div class="rounded-lg border-2 border-yellow-400 bg-yellow-400/10 px-3 py-2 text-sm font-semibold text-yellow-300">Test Mode</div>
	{/if}

	{#if message}
		<div class="app-msg" class:error={message.error} role="status">{message.text}</div>
	{/if}

	{#if saved}
		<div class="app-msg" role="status">Saved</div>
		{#if saved.message}
			<p class="text-sm text-[var(--color-tron-text-primary)]">{saved.message}</p>
		{/if}
		<button type="button" class="app-btn app-btn-primary" onclick={newCapture}>New Capture</button>
		<a class="app-btn" href={saved.href}>Open On Desktop</a>
	{:else}
		<label class="flex flex-col gap-1">
			<span class="app-muted">Session</span>
			<select class="app-input" bind:value={sessionId} disabled={photos.length > 0} aria-label="Session">
				{#each data.sessions as s (s.id)}
					<option value={s.id}>{s.sessionNumber} · {s.openedBy}</option>
				{:else}
					<option value="">No Open Session</option>
				{/each}
			</select>
		</label>
		{#if photos.length === 0}
			<button type="button" class="app-btn" disabled={!!busy} onclick={startSession}>
				{data.test ? 'Start Test Session' : 'Start Session'}
			</button>
		{/if}

		{#if session}
			<label class="app-btn app-btn-primary" class:opacity-50={photos.length >= MAX_PHOTOS}>
				Take Photo
				<input
					type="file" accept="image/*" capture="environment" class="sr-only" aria-label="Take Photo"
					disabled={photos.length >= MAX_PHOTOS} onchange={(e) => take(e.currentTarget)}
				/>
			</label>

			{#if photos.length}
				<ul class="flex flex-col gap-2" aria-label="Photos">
					{#each photos as photo (photo.id)}
						<li class="flex items-center gap-2 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-card)] p-2">
							<img src={photo.url} alt="Photo {photo.id}" class="h-16 w-16 shrink-0 rounded object-cover" />
							<div class="flex min-w-0 flex-1 flex-col gap-1">
								<select class="app-input" bind:value={photo.kind} aria-label="Photo Type">
									{#each PHOTO_KINDS as kind (kind)}
										<option value={kind}>{PHOTO_KIND_LABELS[kind]}</option>
									{/each}
								</select>
								<div class="flex items-center gap-2 text-sm">
									{#if photo.status === 'retry'}
										<button type="button" class="app-btn app-btn-danger" onclick={() => retry(photo)}>Retry</button>
										<span class="truncate text-[var(--color-tron-red)]">{photo.error}</span>
									{:else}
										<span class={photo.status === 'saved' ? 'text-[var(--color-tron-green)]' : 'app-muted'} role="status">{STATUS[photo.status]}</span>
									{/if}
								</div>
							</div>
							<button type="button" class="app-btn" onclick={() => remove(photo)} aria-label="Remove Photo {photo.id}">Remove</button>
						</li>
					{/each}
				</ul>

				<label class="flex flex-col gap-1">
					<span class="app-muted">Purchase Order</span>
					<select class="app-input" bind:value={target} aria-label="Purchase Order">
						{#if data.reader}
							<option value="read">Read From Photos</option>
						{/if}
						{#each session.pos as po (po.id)}
							<option value={po.id}>PO {po.poNumber} · {po.supplierName}</option>
						{/each}
						<option value="new">Enter PO Number</option>
					</select>
				</label>
				{#if target === 'new'}
					<input class="app-input" bind:value={poNumber} placeholder="PO Number" aria-label="PO Number" maxlength="80" autocomplete="off" />
					<input class="app-input" bind:value={supplierName} placeholder="Supplier" aria-label="Supplier" maxlength="120" list="receive-suppliers" autocomplete="off" />
					<datalist id="receive-suppliers">
						{#each data.suppliers as name (name)}
							<option value={name}></option>
						{/each}
					</datalist>
				{/if}

				<button type="button" class="app-btn app-btn-primary" disabled={!canSave} onclick={save}>
					{busy === 'save' ? (target === 'read' ? 'Reading' : 'Saving') : 'Save Photos'}
				</button>
			{/if}
		{/if}
	{/if}
</div>

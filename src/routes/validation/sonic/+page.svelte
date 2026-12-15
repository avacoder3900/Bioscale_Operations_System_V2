<script lang="ts">
	import { deserialize, enhance } from '$app/forms';
	import { goto, invalidateAll } from '$app/navigation';
	import type { ActionResult } from '@sveltejs/kit';

	type Analysis = { state: 'pending' } | { state: 'done'; durationS: number | null } | { state: 'error'; error: string };
	interface Recording {
		id: string; spuUdi: string | null; spuId: string | null; fileName: string | null; size: number | null;
		mimeType: string | null; notes: string | null; recordedBy: string | null; at: string | null; url: string | null;
		assay: string | null; analysis: Analysis; lossless: boolean | null;
		review: { status: 'verified' | 'unusable'; reason: string | null } | null;
		anomalies: { total: number; ignored: number; high: number; medium: number } | null;
	}
	interface Props {
		data: {
			spus: Array<{ id: string; udi: string; status: string }>;
			recent: Recording[];
			maxBytes: number;
			/** Files up to this size (less a margin) go through the form action; bigger ones go up in parts. */
			proxyMaxBytes: number;
			microphone: { label: string; calibrated: boolean } | null;
		};
		form: { error?: string; uploaded?: boolean; sessionId?: string; spuUdi?: string; fileName?: string; size?: number } | null;
	}
	let { data, form }: Props = $props();

	let selectedSpuId = $state('');
	let hasFile = $state(false);
	let uploading = $state(false);
	let progress = $state<number | null>(null);
	let fileNonce = $state(0);
	let clientError = $state<string | null>(null);
	let notice = $state<string | null>(null);
	/** Sessions being analyzed right now (server decode + fingerprint). */
	let busy = $state<Record<string, string>>({});
	let selected = $state<Record<string, boolean>>({});


	const mb = (n: number | null) => (n == null ? '—' : `${(n / 1048576).toFixed(1)} MB`);
	const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : '—');
	const limitLabel = $derived(`${Math.round(data.maxBytes / 1048576)} MB`);
	const shown = $derived(data.recent);
	const selectedUdi = $derived(data.spus.find((s) => s.id === selectedSpuId)?.udi ?? null);
	const selectedIds = $derived(Object.keys(selected).filter((k) => selected[k]));

	// Files over the 4.5 MB proxy cap go up in 4 MB parts (uploadInParts); the cap is 80 MB.
	function onFilePicked(e: Event) {
		const f = (e.currentTarget as HTMLInputElement).files?.[0] ?? null;
		if (f && f.size > data.maxBytes) {
			clientError = `Upload failed: ${f.name} is ${mb(f.size)}, over the ${limitLabel} limit. Record a shorter clip.`;
			hasFile = false;
			return;
		}
		clientError = null;
		hasFile = f != null;
	}

	function describeFailure(result: ActionResult, fallback: string): string {
		if (result.type === 'failure') return (result.data as { error?: string } | undefined)?.error ?? fallback;
		if (result.type === 'error') {
			const status = (result as { status?: number }).status;
			const msg = (result.error as { message?: string } | undefined)?.message;
			return `${fallback}${status ? ` (HTTP ${status})` : ''}${msg ? `: ${msg}` : ''}`;
		}
		return fallback;
	}

	/**
	 * POST one named form action from JS and read its ActionResult. Never throws: a network
	 * failure or a non-JSON body (e.g. Vercel's plain-text timeout page) becomes an error result.
	 */
	async function callAction(name: string, fields: Record<string, string>): Promise<ActionResult> {
		const fd = new FormData();
		for (const [k, v] of Object.entries(fields)) fd.set(k, v);
		let res: Response;
		try {
			res = await fetch(`?/${name}`, { method: 'POST', body: fd, headers: { 'x-sveltekit-action': 'true' } });
		} catch (err) {
			return { type: 'error', error: { message: err instanceof Error ? err.message : String(err) } };
		}
		const text = await res.text();
		try {
			return deserialize(text);
		} catch {
			return { type: 'error', status: res.status, error: { message: text.slice(0, 200) || res.statusText } };
		}
	}

	/** Decode, calibrate, fingerprint and place the window, all on the server. */
	async function analyze(id: string, udi: string | null) {
		busy = { ...busy, [id]: `Analyzing ${udi ?? ''}…` };
		try {
			const r = await callAction('analyze', { sessionId: id });
			if (r.type === 'success') {
				const d = (r.data ?? {}) as { windowError?: string | null };
				notice = d.windowError ? `${udi}: analyzed, but the test window was not placed: ${d.windowError}` : `${udi}: analyzed.`;
				clientError = null;
			} else {
				clientError = describeFailure(r, `Analysis of ${udi} failed`);
			}
		} finally {
			const { [id]: _, ...rest } = busy;
			busy = rest;
			await invalidateAll();
		}
	}

	// ── start the SONIC test without the barcode cartridge ──
	const RECORD_DEVICES = ['Laptop', 'iOS', 'Android'] as const;
	let recordDevice = $state<(typeof RECORD_DEVICES)[number]>('iOS');

	let startSpuId = $state('');
	let starting = $state(false);
	/** The chosen unit's state; Start Sonic Test is offered only while it reports idle. */
	type UnitState = { reachable: true; idle: boolean; mode: number } | { reachable: false; error: string };
	let unitState = $state<UnitState | null>(null);
	let unitStateFor = $state('');
	async function refreshUnitState(id: string) {
		if (!id) return;
		const r = await callAction('unitState', { spuId: id });
		if (id !== startSpuId) return; // the operator picked another unit meanwhile
		unitStateFor = id;
		unitState = r.type === 'success' ? ((r.data as { state: UnitState }).state ?? null) : { reachable: false, error: describeFailure(r, 'state check failed') };
	}
	// Check on pick, then every 15 s while this tab is visible: a unit that starts an assay
	// (barcode, another person) greys the button out.
	$effect(() => {
		const id = startSpuId;
		unitState = null;
		unitStateFor = '';
		if (!id) return;
		void refreshUnitState(id);
		const timer = setInterval(() => {
			if (document.visibilityState === 'visible') void refreshUnitState(id);
		}, 15_000);
		return () => clearInterval(timer);
	});
	const unitIdle = $derived(unitStateFor === startSpuId && unitState?.reachable === true && unitState.idle);
	const unitLabel = $derived(
		!startSpuId ? '' : unitStateFor !== startSpuId || !unitState ? 'Checking…' : !unitState.reachable ? 'Not Reachable' : unitState.idle ? 'Idle' : 'Running'
	);
	async function startTest() {
		if (!startSpuId || starting || !unitIdle) return;
		const udi = data.spus.find((s) => s.id === startSpuId)?.udi ?? '';
		starting = true;
		clientError = null;
		notice = null;
		try {
			const r = await callAction('startRun', { spuId: startSpuId });
			if (r.type === 'success') {
				notice = `Sonic Test started on ${udi}.`;
				// The recording that follows is of this unit.
				selectedSpuId = startSpuId;
			} else clientError = describeFailure(r, `Sonic Test not started on ${udi}`);
		} finally {
			starting = false;
			void refreshUnitState(startSpuId);
		}
	}

	function compareSelected() {
		if (selectedIds.length < 2) return;
		goto(`/validation/sonic/compare?ids=${selectedIds.join(',')}`);
	}

	// ── batch: several recordings at once, the unit read from each file name ──
	type BatchRow = {
		key: number;
		file: File;
		spuId: string;
		state: 'ready' | 'skip' | 'uploading' | 'analyzing' | 'done' | 'error';
		msg: string;
		sessionId?: string;
	};
	let batch = $state<BatchRow[]>([]);
	let batchRunning = $state(false);
	let batchNonce = $state(0);
	const batchDone = $derived(batch.filter((r) => r.state === 'done' && r.sessionId));
	const batchReady = $derived(batch.filter((r) => r.state === 'ready' && r.spuId));

	/**
	 * "210.m4a", "spu226 audio.m4a", "SPU229_bcode.wav" → the SPU whose UDI ends in that
	 * number. Only an unambiguous match is filled in; otherwise the row asks for the unit.
	 */
	function spuFromName(name: string): string {
		const m = /(\d{3,4})/.exec(name);
		if (!m) return '';
		const n = Number(m[1]);
		const hits = data.spus.filter((s) => {
			const t = /-0*(\d+)$/.exec(s.udi);
			return t != null && Number(t[1]) === n;
		});
		return hits.length === 1 ? hits[0].id : '';
	}

	function onBatchPicked(e: Event) {
		const files = [...((e.currentTarget as HTMLInputElement).files ?? [])];
		batch = files.map((file, key) => {
			const spuId = spuFromName(file.name);
			if (file.size > data.maxBytes)
				return { key, file, spuId, state: 'skip', msg: `${mb(file.size)} — over the ${limitLabel} limit` };
			return { key, file, spuId, state: 'ready', msg: spuId ? '' : 'pick the unit' };
		});
	}

	function setRow(key: number, patch: Partial<BatchRow>) {
		batch = batch.map((r) => (r.key === key ? { ...r, ...patch } : r));
	}

	/** Store then analyze each file in turn, through the same actions as the single upload. */
	async function runBatch() {
		batchRunning = true;
		clientError = null;
		try {
			for (const row of batchReady) {
				setRow(row.key, { state: 'uploading', msg: 'uploading…' });
				if (!fitsProxy(row.file)) {
					const r = await uploadInParts(row.file, row.spuId, '', (pct) => setRow(row.key, { msg: `uploading… ${pct}%` }));
					if ('error' in r) setRow(row.key, { state: 'error', msg: r.error });
					else
						setRow(row.key, r.analyzed
							? { state: 'done', msg: 'stored and analyzed', sessionId: r.sessionId }
							: { state: 'error', msg: `stored, but analysis failed${r.analysisError ? `: ${r.analysisError}` : ''}`, sessionId: r.sessionId });
					continue;
				}
				const fd = new FormData();
				fd.set('spuId', row.spuId);
				fd.set('notes', '');
				fd.set('file', row.file);
				let up: ActionResult;
				try {
					const res = await fetch('?/upload', { method: 'POST', body: fd, headers: { 'x-sveltekit-action': 'true' } });
					const text = await res.text();
					try {
						up = deserialize(text);
					} catch {
						up = { type: 'error', status: res.status, error: { message: text.slice(0, 200) || res.statusText } };
					}
				} catch (err) {
					up = { type: 'error', error: { message: err instanceof Error ? err.message : String(err) } };
				}
				const sessionId = up.type === 'success' ? (up.data as { sessionId?: string } | undefined)?.sessionId : undefined;
				if (!sessionId) {
					setRow(row.key, { state: 'error', msg: describeFailure(up, 'upload failed') });
					continue;
				}
				setRow(row.key, { state: 'analyzing', msg: 'analyzing…', sessionId });
				const an = await callAction('analyze', { sessionId });
				setRow(row.key, an.type === 'success' ? { state: 'done', msg: 'stored and analyzed' } : { state: 'error', msg: describeFailure(an, 'stored, but analysis failed') });
			}
		} finally {
			batchRunning = false;
			await invalidateAll();
		}
	}

	function compareBatch() {
		goto(`/validation/sonic/compare?ids=${batchDone.map((r) => r.sessionId).join(',')}`);
	}

	/** Files that fit the proxied form POST (Vercel's 4.5 MB body cap, less a margin for the other fields). */
	function fitsProxy(file: File): boolean {
		return file.size <= data.proxyMaxBytes - 64 * 1024;
	}

	type PartsResult = { sessionId: string; spuUdi: string; fileName: string; size: number; analyzed: boolean; analysisError: string | null };

	/**
	 * Big files: send the file to BIMS in 4 MB parts (each under the 4.5 MB body cap), then
	 * ask BIMS to join them, check them against the file's SHA-256, store it in R2 and
	 * analyze it. Never throws.
	 */
	async function uploadInParts(file: File, spuId: string, notes: string, onProgress: (pct: number) => void): Promise<PartsResult | { error: string }> {
		const PART = 4 * 1024 * 1024;
		try {
			const sha = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
			const sha256 = Array.from(new Uint8Array(sha), (x) => x.toString(16).padStart(2, '0')).join('');
			const uploadId = crypto.randomUUID().replace(/-/g, '');
			const count = Math.ceil(file.size / PART);
			for (let n = 0; n < count; n++) {
				let lastError = '';
				for (let attempt = 0; attempt < 3; attempt++) {
					try {
						// A part with no Content-Type arrives empty at the server, so name one.
						const res = await fetch(`/validation/sonic/parts?uploadId=${uploadId}&part=${n}`, {
							method: 'PUT',
							headers: { 'Content-Type': 'application/octet-stream' },
							body: file.slice(n * PART, (n + 1) * PART)
						});
						if (res.ok) {
							lastError = '';
							break;
						}
						lastError = `HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`;
					} catch (err) {
						lastError = err instanceof Error ? err.message : String(err);
					}
				}
				if (lastError) return { error: `Upload failed on part ${n + 1} of ${count}: ${lastError}` };
				onProgress(Math.round(((n + 1) / count) * 100));
			}
			const res = await fetch('/validation/sonic/parts', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ uploadId, parts: count, size: file.size, sha256, spuId, fileName: file.name, mimeType: file.type, notes })
			});
			const body = await res.json().catch(() => null);
			if (!res.ok || !body?.sessionId) return { error: `Upload failed: ${body?.error ?? `HTTP ${res.status}`}` };
			return body as PartsResult;
		} catch (err) {
			return { error: `Upload failed: ${err instanceof Error ? err.message : String(err)}` };
		}
	}

	/** Single form, big file: parts upload, then show the result like the proxied path. */
	async function partsUpload(formData: FormData) {
		const file = formData.get('file');
		const spuId = formData.get('spuId')?.toString() ?? '';
		const notes = formData.get('notes')?.toString() ?? '';
		if (!(file instanceof File) || file.size === 0) {
			clientError = 'Choose the audio file. If it lives in iCloud, open it in the Files app first so it downloads to the phone.';
			return;
		}
		uploading = true;
		clientError = null;
		notice = null;
		progress = 0;
		try {
			const r = await uploadInParts(file, spuId, notes, (pct) => (progress = pct));
			if ('error' in r) {
				clientError = `${r.error}. The recording was not stored.`;
				return;
			}
			notice = r.analyzed
				? `Stored ${r.fileName} (${mb(r.size)}) against ${r.spuUdi} and analyzed it.`
				: `Stored ${r.fileName} (${mb(r.size)}) against ${r.spuUdi}, but analysis failed${r.analysisError ? `: ${r.analysisError}` : ''}.`;
			hasFile = false;
			fileNonce += 1;
			await invalidateAll();
		} finally {
			uploading = false;
			progress = null;
		}
	}
</script>


<div class="space-y-6">
	<div class="flex flex-wrap items-start justify-between gap-4">
		<div>
			<h1 class="tron-heading text-2xl font-bold">Sonic Fingerprint</h1>
			<p class="tron-text-muted mt-1 text-sm">
				Microphone: {data.microphone ? `${data.microphone.label}${data.microphone.calibrated ? ', Calibrated' : ''}` : 'Not Set'}
			</p>
		</div>
		<a href="/validation/sonic/compare" class="rounded border border-[var(--color-tron-cyan)] px-4 py-2 text-sm text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/10" style="min-height: 44px; display: inline-flex; align-items: center;">
			Compare Recordings
		</a>
	</div>

	{#if clientError ?? form?.error}
		<div class="rounded-lg bg-[var(--color-tron-red)]/10 p-4 text-sm text-[var(--color-tron-red)]">{clientError ?? form?.error}</div>
	{/if}
	{#if form?.uploaded && !clientError}
		<div class="rounded-lg bg-[var(--color-tron-green)]/10 p-4 text-sm text-[var(--color-tron-green)]">
			Stored {form.fileName} ({mb(form.size ?? null)}) against {form.spuUdi}.
			{#if form.sessionId}<a href="/validation/sonic/{form.sessionId}" class="ml-2 underline">Open Recording</a>{/if}
		</div>
	{/if}
	{#if notice}
		<div class="rounded-lg bg-[var(--color-tron-cyan)]/10 p-3 text-sm text-[var(--color-tron-cyan)]">{notice}</div>
	{/if}
	{#each Object.entries(busy) as [id, msg] (id)}
		<div class="rounded-lg bg-[var(--color-tron-orange)]/10 p-3 text-sm text-[var(--color-tron-orange)]">{msg}</div>
	{/each}

	<div class="tron-card p-6">
		<h2 class="tron-heading mb-3 text-lg font-semibold">How To Record</h2>
		<div class="mb-3 flex gap-2" role="group" aria-label="Recording Device">
			{#each RECORD_DEVICES as d (d)}
				<button
					type="button"
					onclick={() => (recordDevice = d)}
					aria-pressed={recordDevice === d}
					class="rounded border px-4 text-sm {recordDevice === d
						? 'border-[var(--color-tron-cyan)] bg-[var(--color-tron-cyan)]/15 text-[var(--color-tron-cyan)]'
						: 'border-[var(--color-tron-border)] tron-text-muted'}"
					style="min-height: 44px;">{d}</button
				>
			{/each}
		</div>
		<div class="grid gap-4 md:grid-cols-2">
			<div>
				<h3 class="mb-1 text-sm font-semibold">{recordDevice === 'Laptop' ? 'Laptop With Audacity' : recordDevice}</h3>
				<ol class="list-decimal space-y-1 pl-5 text-sm">
					{#if recordDevice === 'iOS'}
						<li>Plug The iMM-6C Into The Phone</li>
						<li>Control Center: Choose iMM-6C, Input Level All The Way Up</li>
						<li>Record With Voice Memos</li>
						<li>Voice Memos Settings: Lossless, Mono</li>
						<li>Share The Memo Without Editing It</li>
					{:else if recordDevice === 'Android'}
						<li>Install Auphonic Edit From Google Play</li>
						<li>Plug The iMM-6C Into The Phone</li>
						<li>Record With Auphonic Edit</li>
						<li>Auphonic Settings: WAV, 48000 Hz, Mono</li>
						<li>Share The File Without Editing It</li>
					{:else}
						<li>Install Audacity From audacityteam.org</li>
						<li>Plug The iMM-6C Into The Laptop</li>
						<li>Sound Settings: iMM-6C Input Volume All The Way Up</li>
						<li>Audio Setup: Recording Device iMM-6C, 1 (Mono) Recording Channel</li>
						<li>Project Rate: 48000 Hz</li>
						<li>File, Export Audio: WAV, Without Editing It</li>
					{/if}
				</ol>
			</div>
			<div>
				<h3 class="mb-1 text-sm font-semibold">Every Recording</h3>
				<ol class="list-decimal space-y-1 pl-5 text-sm">
					<li>Microphone On The Table, Pointed At The Cartridge Slot</li>
					<li>As Close To The SPU As Possible Without Touching</li>
					<li>Same Spot Every Time</li>
					<li>One SPU Per Recording</li>
					<li>Start Recording</li>
					<li>Start The Sonic Test: Press Start Sonic Test Below, Or Insert The SONIC Cartridge</li>
					<li>Hands Off Until The Stage Settles, Then Stop</li>
					<li>Upload The Recording Below</li>
				</ol>
			</div>
		</div>
	</div>

	<div class="tron-card space-y-4 p-6">
		<h2 class="tron-heading text-lg font-semibold">Start SPU Sonic Test</h2>
		<div class="flex flex-wrap items-end gap-4">
			<div class="min-w-[240px] flex-1">
				<label for="sonic-start-unit" class="tron-label">Unit</label>
				<select id="sonic-start-unit" bind:value={startSpuId} class="tron-select w-full" style="min-height: 44px;">
					<option value="" disabled>Choose Unit</option>
					{#each data.spus as s (s.id)}
						<option value={s.id}>{s.udi} — {s.status}</option>
					{/each}
				</select>
			</div>
			{#if unitLabel}
				<span
					class="rounded px-2 py-1 text-sm {unitLabel === 'Idle'
						? 'bg-[var(--color-tron-green)]/15 text-[var(--color-tron-green)]'
						: unitLabel === 'Running'
							? 'bg-[var(--color-tron-orange)]/15 text-[var(--color-tron-orange)]'
							: unitLabel === 'Not Reachable'
								? 'bg-[var(--color-tron-red)]/15 text-[var(--color-tron-red)]'
								: 'tron-text-muted'}"
					style="min-height: 44px; display: inline-flex; align-items: center;"
					title={unitState && !unitState.reachable ? unitState.error : ''}>{unitLabel}</span
				>
			{/if}
			<button
				type="button"
				onclick={startTest}
				disabled={!startSpuId || starting || !unitIdle}
				class="rounded-lg bg-[var(--color-tron-blue)] px-6 py-3 text-lg font-semibold text-[var(--color-tron-bg-primary)] transition-all hover:bg-[var(--color-tron-blue)]/90 disabled:cursor-not-allowed disabled:opacity-50"
				style="min-height: 44px"
			>
				{starting ? 'Starting…' : 'Start Sonic Test'}
			</button>
		</div>
	</div>

	<form
		method="POST"
		action="?/upload"
		enctype="multipart/form-data"
		use:enhance={({ cancel, formData }) => {
			// Files too big for this POST (Vercel's 4.5 MB body cap, less a margin for the
			// other form fields) go up in 4 MB parts through BIMS.
			const picked = formData.get('file');
			if (picked instanceof File && !fitsProxy(picked)) {
				cancel();
				void partsUpload(formData);
				return;
			}
			uploading = true;
			clientError = null;
			return async ({ result, update }) => {
				try {
					if (result.type === 'error') {
						// Vercel's 413 comes back as plain text, so enhance can't parse it as an
						// action result. Surface it here instead of dropping to the error page.
						const status = (result as { status?: number }).status;
						const msg = (result.error as { message?: string } | undefined)?.message;
						clientError = status === 413 || /JSON|Unexpected token/i.test(msg ?? '')
							? 'Upload failed: the file is over the 4.5 MB limit and was rejected before it reached the server.'
							: `Upload failed${status ? ` (HTTP ${status})` : ''}${msg ? `: ${msg}` : ''}. The recording was not stored.`;
						return;
					}
					await update({ reset: result.type === 'success' });
					if (result.type === 'success') {
						hasFile = false;
						fileNonce += 1;
						const d = result.data as { sessionId?: string; spuUdi?: string } | undefined;
						if (d?.sessionId) void analyze(d.sessionId, d.spuUdi ?? null);
					}
				} finally {
					uploading = false;
				}
			};
		}}
		class="tron-card space-y-4 p-6"
	>
		<h2 class="tron-heading text-lg font-semibold">Upload Recording</h2>
		<div class="grid gap-4 md:grid-cols-2">
			<div>
				<label for="sonic-unit" class="tron-label">Unit</label>
				<select id="sonic-unit" name="spuId" bind:value={selectedSpuId} class="tron-select w-full" style="min-height: 44px;" required>
					<option value="" disabled>Choose Unit</option>
					{#each data.spus as s (s.id)}
						<option value={s.id}>{s.udi} — {s.status}</option>
					{/each}
				</select>
			</div>
			<div>
				<label for="sonic-file" class="tron-label">Recording</label>
				{#key fileNonce}
					<input
						id="sonic-file"
						type="file"
						name="file"
						accept="audio/*,.wav,.m4a,.mp3,.aac,.ogg,.webm,.flac,.caf"
						class="tron-input w-full"
						style="min-height: 44px;"
						onchange={onFilePicked}
						required
					/>
				{/key}
			</div>
		</div>
		<div>
			<label for="sonic-notes" class="tron-label">Notes</label>
			<input id="sonic-notes" name="notes" type="text" class="tron-input w-full" style="min-height: 44px;" placeholder="Anything Unusual" />
		</div>
		{#if selectedUdi}
			<p class="text-center text-sm">Uploading For <b class="font-mono text-[var(--color-tron-cyan)]">{selectedUdi}</b></p>
		{/if}
		<button
			type="submit"
			disabled={!selectedSpuId || !hasFile || uploading}
			class="w-full rounded-lg bg-[var(--color-tron-orange)] px-6 py-4 text-lg font-semibold text-[var(--color-tron-bg-primary)] transition-all hover:bg-[var(--color-tron-orange)]/90 disabled:cursor-not-allowed disabled:opacity-50"
			style="min-height: 44px"
		>
			{#if uploading}
				{progress == null ? 'Uploading…' : progress < 100 ? `Uploading… ${progress}%` : 'Recording…'}
			{:else}
				Store Recording
			{/if}
		</button>
	</form>

	<!-- several recordings at once -->
	<div class="tron-card space-y-3 p-6">
		<h2 class="tron-heading text-lg font-semibold">Several Recordings At Once</h2>
		{#key batchNonce}
			<input
				type="file"
				multiple
				accept="audio/*,.wav,.m4a,.mp3,.aac,.ogg,.webm,.flac,.caf"
				aria-label="Recording Files"
				class="tron-input w-full"
				style="min-height: 44px;"
				onchange={onBatchPicked}
				disabled={batchRunning}
			/>
		{/key}
		{#if batch.length}
			<div class="overflow-x-auto">
				<table class="w-full text-sm">
					<thead>
						<tr class="text-left text-xs text-[var(--color-tron-text-secondary)]">
							<th class="px-2 py-1">File</th><th class="px-2 py-1">Unit</th><th class="px-2 py-1">Size</th><th class="px-2 py-1">Status</th>
						</tr>
					</thead>
					<tbody>
						{#each batch as r (r.key)}
							<tr class="border-t border-[var(--color-tron-border)]/40">
								<td class="px-2 py-1 font-mono">{r.file.name}</td>
								<td class="px-2 py-1">
									<select
										value={r.spuId}
										onchange={(e) => {
											const v = (e.currentTarget as HTMLSelectElement).value;
											setRow(r.key, { spuId: v, msg: r.state === 'ready' ? '' : r.msg });
										}}
										disabled={batchRunning || r.state !== 'ready'}
										aria-label={`Unit For ${r.file.name}`}
										class="tron-select text-sm"
										style="min-height: 40px;"
									>
										<option value="">Choose Unit</option>
										{#each data.spus as s (s.id)}<option value={s.id}>{s.udi}</option>{/each}
									</select>
								</td>
								<td class="px-2 py-1">{mb(r.file.size)}</td>
								<td
									class="px-2 py-1 text-xs {r.state === 'done'
										? 'text-[var(--color-tron-green)]'
										: r.state === 'error' || r.state === 'skip'
											? 'text-[var(--color-tron-red)]'
											: r.state === 'ready'
												? 'tron-text-muted'
												: 'text-[var(--color-tron-orange)]'}">{r.msg || (r.state === 'ready' ? 'ready' : r.state)}</td
								>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
			<div class="flex flex-wrap gap-3">
				<button
					type="button"
					onclick={runBatch}
					disabled={batchRunning || !batchReady.length}
					class="rounded-lg bg-[var(--color-tron-orange)] px-5 py-2 font-semibold text-[var(--color-tron-bg-primary)] disabled:opacity-50"
					style="min-height: 44px;"
				>
					{batchRunning ? 'Working…' : `Store And Analyze ${batchReady.length}`}
				</button>
				{#if batchDone.length >= 2 && !batchRunning}
					<button type="button" onclick={compareBatch} class="rounded-lg bg-[var(--color-tron-cyan)] px-5 py-2 font-semibold text-[var(--color-tron-bg-primary)]" style="min-height: 44px;">
						Compare These {batchDone.length}
					</button>
				{/if}
				{#if !batchRunning}
					<button type="button" onclick={() => { batch = []; batchNonce += 1; }} class="rounded border border-[var(--color-tron-border)] px-4 text-sm" style="min-height: 44px;">Clear</button>
				{/if}
			</div>
		{/if}
	</div>

	<details open class="tron-card p-4">
		<summary class="tron-heading cursor-pointer text-sm font-semibold uppercase tracking-wide" style="min-height: 44px; display: flex; align-items: center;">
			Recordings ({shown.length})
		</summary>
		<div class="mb-3 flex flex-wrap items-center gap-3">
			<button type="button" onclick={compareSelected} disabled={selectedIds.length < 2} class="ml-auto rounded bg-[var(--color-tron-cyan)] px-3 py-2 text-sm font-semibold text-[var(--color-tron-bg-primary)] disabled:opacity-40" style="min-height: 44px;">
				Compare Selected ({selectedIds.length})
			</button>
		</div>
		{#if shown.length === 0}
			<p class="text-sm text-[var(--color-tron-text-secondary)]">None Yet</p>
		{:else}
			<div class="space-y-3">
				{#each shown as r (r.id)}
					<div class="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-[var(--color-tron-border)]/50 pb-3 text-sm">
						<label class="inline-flex items-center justify-center" style="min-height: 44px; min-width: 44px;">
							<input type="checkbox" bind:checked={selected[r.id]} disabled={r.analysis.state !== 'done'} aria-label={`Select ${r.spuUdi ?? 'Recording'} To Compare`} class="h-5 w-5" />
						</label>
						{#if r.spuId}
							<a href={`/spu/${r.spuId}`} class="inline-flex items-center font-mono font-bold text-[var(--color-tron-cyan)] hover:underline" style="min-height: 44px;">{r.spuUdi ?? '—'}</a>
						{:else}
							<span class="font-mono font-bold">{r.spuUdi ?? '—'}</span>
						{/if}
						{#if r.lossless === false}
							<span class="rounded bg-[var(--color-tron-text-secondary)]/15 px-2 py-0.5 text-xs">Compressed</span>
						{/if}
						{#if busy[r.id]}
							<span class="rounded bg-[var(--color-tron-orange)]/15 px-2 py-0.5 text-xs text-[var(--color-tron-orange)]">Analyzing</span>
						{:else if r.analysis.state === 'done'}
							<span class="rounded bg-[var(--color-tron-green)]/15 px-2 py-0.5 text-xs text-[var(--color-tron-green)]">Analyzed</span>
						{:else if r.analysis.state === 'error'}
							<span class="rounded bg-[var(--color-tron-red)]/15 px-2 py-0.5 text-xs text-[var(--color-tron-red)]" title={r.analysis.error}>{r.analysis.error}</span>
						{:else}
							<span class="rounded bg-[var(--color-tron-text-secondary)]/15 px-2 py-0.5 text-xs">Not Analyzed</span>
						{/if}
						{#if r.review?.status === 'unusable'}
							<span class="rounded bg-[var(--color-tron-red)]/15 px-2 py-0.5 text-xs text-[var(--color-tron-red)]" title={r.review.reason ?? ''}>Unusable</span>
						{:else if r.analysis.state === 'done' && !r.review}
							<span class="rounded bg-[var(--color-tron-text-secondary)]/15 px-2 py-0.5 text-xs">No Test Window</span>
						{/if}
						{#if r.anomalies}
							<span class="rounded px-2 py-0.5 text-xs font-semibold {r.anomalies.total === 0 ? 'bg-[var(--color-tron-green)]/15 text-[var(--color-tron-green)]' : r.anomalies.high ? 'bg-[var(--color-tron-red)]/15 text-[var(--color-tron-red)]' : 'bg-[var(--color-tron-cyan)]/15 text-[var(--color-tron-cyan)]'}">
								{r.anomalies.total === 0 ? 'No Anomalies' : `${r.anomalies.total} ${r.anomalies.total === 1 ? 'Anomaly' : 'Anomalies'}${r.anomalies.high ? ` (${r.anomalies.high} High)` : ''}`}
							</span>
						{/if}
						<span class="tron-text-primary">{r.fileName ?? '—'}</span>
						<span class="tron-text-muted text-xs">{mb(r.size)} · {when(r.at)} · {r.recordedBy ?? '—'}</span>
						{#if r.notes}<span class="tron-text-muted text-xs">{r.notes}</span>{/if}
						{#if r.url}
							<audio controls preload="none" src={r.url} class="h-8"></audio>
						{/if}
						<span class="ml-auto flex items-center gap-3 text-xs">
							{#if r.analysis.state === 'done'}
								<a href="/validation/sonic/{r.id}" class="inline-flex items-center font-semibold text-[var(--color-tron-cyan)] hover:underline" style="min-height: 44px;">Review</a>
							{/if}
							<button type="button" class="text-[var(--color-tron-cyan)] hover:underline disabled:opacity-40" style="min-height: 44px;" disabled={!!busy[r.id]} onclick={() => analyze(r.id, r.spuUdi)}>
								{r.analysis.state === 'pending' ? 'Analyze' : 'Re-Analyze'}
							</button>
							{#if r.url}<a href={r.url} class="inline-flex items-center text-[var(--color-tron-cyan)] hover:underline" style="min-height: 44px;" download>Download</a>{/if}
						</span>
					</div>
				{/each}
			</div>
		{/if}
	</details>
</div>

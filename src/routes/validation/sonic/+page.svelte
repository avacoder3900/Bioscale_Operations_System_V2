<script lang="ts">
	import UnitPicker from '$lib/components/validation/UnitPicker.svelte';
	import { deserialize } from '$app/forms';
	import { HideToggle } from '$lib/robot-arm/hide-toggle.svelte';
	import { goto, invalidateAll } from '$app/navigation';
	import type { ActionResult } from '@sveltejs/kit';

	type Analysis = { state: 'pending' } | { state: 'done'; durationS: number | null } | { state: 'error'; error: string };
	interface Recording {
		id: string; spuUdi: string | null; spuId: string | null; fileName: string | null; size: number | null;
		mimeType: string | null; notes: string | null; recordedBy: string | null; at: string | null; url: string | null;
		assay: string | null; analysis: Analysis; lossless: boolean | null;
		unusable: { reason: string | null } | null;
		motion: { matched: number; of: number; problems: string[] } | null;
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

	let clientError = $state<string | null>(null);
	let notice = $state<string | null>(null);
	/** Sessions being analyzed right now (server decode + fingerprint). */
	let busy = $state<Record<string, string>>({});
	let selected = $state<Record<string, boolean>>({});


	const mb = (n: number | null) => (n == null ? '—' : `${(n / 1048576).toFixed(1)} MB`);
	const pad2 = (n: number) => String(n).padStart(2, '0');
	/** "Dec 9 2026 22:42" */
	const when = (iso: string | null) => {
		if (!iso) return '—';
		const d = new Date(iso);
		return `${d.toLocaleString('en-US', { month: 'short' })} ${d.getDate()} ${d.getFullYear()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
	};
	const limitLabel = $derived(`${Math.round(data.maxBytes / 1048576)} MB`);
	/** Recordings grouped by unit: one bubble per SPU that has recordings, plus Unassigned. */
	const NO_UNIT = '__unassigned';
	const recKey = (r: Recording) => r.spuUdi ?? NO_UNIT;
	const recUnits = $derived.by(() => {
		const statusOf = new Map(data.spus.map((s) => [s.udi, s.status]));
		const units = new Map<string, { id: string; udi: string; status: string | null }>();
		for (const r of data.recent) {
			const k = recKey(r);
			if (!units.has(k)) units.set(k, { id: k, udi: r.spuUdi ?? 'Unassigned', status: r.spuUdi ? (statusOf.get(r.spuUdi) ?? null) : null });
		}
		return [...units.values()];
	});
	/** '' = All (every recording, newest first). */
	let recUnitPick = $state('');
	const recUnit = $derived(recUnits.some((u) => u.id === recUnitPick) ? recUnitPick : '');
	/** Picking the SPU already shown goes back to All. */
	const pickRecUnit = (uid: string) => (recUnitPick = uid === recUnit ? '' : uid);
	const shown = $derived(recUnit ? data.recent.filter((r) => recKey(r) === recUnit) : data.recent);
	const recordingsPanel = new HideToggle('sonic:recordings-hidden', { hiddenByDefault: false });
	const selectedIds = $derived(Object.keys(selected).filter((k) => selected[k]));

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

	/** Decode, calibrate, fingerprint and analyze the motion, all on the server. */
	async function analyze(id: string, udi: string | null) {
		busy = { ...busy, [id]: `Analyzing ${udi ?? ''}…` };
		try {
			const r = await callAction('analyze', { sessionId: id });
			if (r.type === 'success') {
				notice = `${udi}: analyzed.`;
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
				if (!uploadUnits.includes(startSpuId)) uploadUnits = [...uploadUnits, startSpuId];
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

	// ── upload: one or more recordings; each file's unit comes from the number in its name ──
	type UpFile = {
		key: number;
		file: File;
		/** The unit the file name points at ('' when the name gives none, or more than one). */
		nameSpuId: string;
		/** The unit this file is stored against: from its name, or set with Set Unit. */
		spuId: string;
		state: 'ready' | 'skip' | 'uploading' | 'analyzing' | 'done' | 'error';
		msg: string;
		sessionId?: string;
	};
	let upFiles = $state<UpFile[]>([]);
	/** Units picked before any file (e.g. by Start Sonic Test); used when no file name gives one. */
	let uploadUnits = $state<string[]>([]);
	/** The file the next bubble click goes to. */
	let armedKey = $state<number | null>(null);
	let uploadNotes = $state('');
	let running = $state(false);
	let filesNonce = $state(0);

	/**
	 * "210.m4a", "spu226 audio.m4a", "SPU229_bcode.wav" → the SPU whose UDI ends in that
	 * number. Only an unambiguous match is filled in.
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

	const assigned = $derived(Object.fromEntries(upFiles.map((f) => [f.key, f.spuId])) as Record<number, string>);
	const upReady = $derived(upFiles.filter((f) => f.state === 'ready' && f.spuId));
	/** Bubbles lit: every unit a file uses, or the pre-picked units before any file. */
	const unitsInUse = $derived(upFiles.length ? [...new Set(upFiles.map((f) => f.spuId).filter(Boolean))] : uploadUnits);
	const armedFile = $derived(upFiles.find((f) => f.key === armedKey) ?? null);
	/** The next ready file without a unit after `afterKey` (wrapping), or null. */
	function nextUnassigned(afterKey: number | null): number | null {
		const open = upFiles.filter((f) => f.state === 'ready' && !f.spuId);
		return (open.find((f) => afterKey == null || f.key > afterKey) ?? open[0])?.key ?? null;
	}

	/**
	 * Bubble click. A file is armed: it gets this unit and the next file without one is armed.
	 * Nothing armed: before any file, toggle the pre-picked units; with files, a lit unit is
	 * taken off every file using it, an unlit one goes to the first file without a unit.
	 */
	function pickUnit(uid: string) {
		if (running) return;
		if (!upFiles.length) {
			uploadUnits = uploadUnits.includes(uid) ? uploadUnits.filter((v) => v !== uid) : [...uploadUnits, uid];
			return;
		}
		if (armedKey != null) {
			const k = armedKey;
			setFile(k, { spuId: uid });
			armedKey = nextUnassigned(k);
			return;
		}
		if (unitsInUse.includes(uid)) {
			upFiles = upFiles.map((f) => (f.spuId === uid && f.state === 'ready' ? { ...f, spuId: '' } : f));
			return;
		}
		const k = nextUnassigned(null);
		if (k != null) setFile(k, { spuId: uid });
	}

	function armFile(key: number) {
		armedKey = armedKey === key ? null : key;
	}
	const upDone = $derived(upFiles.filter((f) => f.state === 'done' && f.sessionId));
	const udiOf = (id: string) => data.spus.find((s) => s.id === id)?.udi ?? '';

	function onFilesPicked(e: Event) {
		const files = [...((e.currentTarget as HTMLInputElement).files ?? [])];
		upFiles = files.map((file, key) => {
			const nameSpuId = spuFromName(file.name);
			if (file.size > data.maxBytes) return { key, file, nameSpuId, spuId: nameSpuId, state: 'skip', msg: `${mb(file.size)}, over the ${limitLabel} limit` };
			return { key, file, nameSpuId, spuId: nameSpuId, state: 'ready', msg: '' };
		});
		// If no file name gives a unit, the pre-picked units go to the files in order
		// (e.g. one "New Recording.m4a" right after Start Sonic Test).
		if (!upFiles.some((f) => f.nameSpuId)) {
			const pre = [...uploadUnits];
			upFiles = upFiles.map((f) => (f.state === 'ready' && pre.length ? { ...f, spuId: pre.shift()! } : f));
		}
		uploadUnits = [];
		// The first file without a unit waits for the next bubble click.
		armedKey = nextUnassigned(null);
	}

	function setFile(key: number, patch: Partial<UpFile>) {
		upFiles = upFiles.map((f) => (f.key === key ? { ...f, ...patch } : f));
	}

	function clearUpload() {
		upFiles = [];
		uploadUnits = [];
		armedKey = null;
		uploadNotes = '';
		filesNonce += 1;
	}

	/** Store then analyze each file in turn; big files go up in parts. */
	async function runUpload() {
		running = true;
		armedKey = null;
		clientError = null;
		try {
			for (const f of upReady) {
				const spuId = assigned[f.key];
				setFile(f.key, { state: 'uploading', msg: 'uploading…' });
				if (!fitsProxy(f.file)) {
					const r = await uploadInParts(f.file, spuId, uploadNotes, (pct) => setFile(f.key, { msg: `uploading… ${pct}%` }));
					if ('error' in r) setFile(f.key, { state: 'error', msg: r.error });
					else
						setFile(f.key, r.analyzed
							? { state: 'done', msg: 'stored and analyzed', sessionId: r.sessionId }
							: { state: 'error', msg: `stored, but analysis failed${r.analysisError ? `: ${r.analysisError}` : ''}`, sessionId: r.sessionId });
					continue;
				}
				const fd = new FormData();
				fd.set('spuId', spuId);
				fd.set('notes', uploadNotes);
				fd.set('file', f.file);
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
					setFile(f.key, { state: 'error', msg: describeFailure(up, 'upload failed') });
					continue;
				}
				setFile(f.key, { state: 'analyzing', msg: 'analyzing…', sessionId });
				const an = await callAction('analyze', { sessionId });
				setFile(f.key, an.type === 'success' ? { state: 'done', msg: 'stored and analyzed' } : { state: 'error', msg: describeFailure(an, 'stored, but analysis failed') });
			}
		} finally {
			running = false;
			await invalidateAll();
		}
	}

	function compareUploaded() {
		goto(`/validation/sonic/compare?ids=${upDone.map((f) => f.sessionId).join(',')}`);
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

</script>


<div class="space-y-6">
	<div class="flex flex-wrap items-start justify-between gap-4">
		<div>
			<h1 class="tron-heading text-2xl font-bold">Sonic Fingerprint</h1>
			<p class="tron-text-muted mt-1 text-sm">
				Microphone: {data.microphone ? `${data.microphone.label}${data.microphone.calibrated ? ", Calibrated With Manufacturer's File" : ''}` : 'Not Set'}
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
						<li>iOS Settings App, Apps, Voice Memos: Audio Quality Lossless, Stereo Recording Off</li>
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
					<li>Place The Microphone As Close To The SPU As Possible Without Touching It</li>
					<li>Start Recording</li>
					<li>Start The Sonic Test: Press Start Sonic Test Below, Or Insert The SONIC Cartridge</li>
					<li>Wait 5 Minutes After The Beep Without Touching Anything, Then Stop Recording</li>
					<li>Upload The Recording Below</li>
				</ol>
			</div>
		</div>
	</div>

	<div class="tron-card space-y-4 p-6">
		<h2 class="tron-heading text-lg font-semibold">Start SPU Sonic Test</h2>
		<div class="flex flex-wrap items-end gap-4">
			<div class="w-full">
				<span class="tron-label">Unit</span>
				<UnitPicker id="sonic-start-unit" bind:value={startSpuId} units={data.spus.map((s) => ({ id: s.id, udi: s.udi, status: s.status, detail: s.status }))} />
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

	<div class="tron-card space-y-4 p-6">
		<h2 class="tron-heading text-lg font-semibold">Upload Recordings</h2>
		<div>
			<label for="sonic-files" class="tron-label">Recording Files</label>
			{#key filesNonce}
				<input
					id="sonic-files"
					type="file"
					multiple
					accept="audio/*,.wav,.m4a,.mp3,.aac,.ogg,.webm,.flac,.caf"
					class="tron-input w-full"
					style="min-height: 44px;"
					onchange={onFilesPicked}
					disabled={running}
				/>
			{/key}
		</div>
		<div>
			<span class="tron-label">Units</span>
			{#if armedFile}
				<p class="mb-1 text-sm text-[var(--color-tron-orange)]">Unit For <span class="font-mono">{armedFile.file.name}</span></p>
			{/if}
			<UnitPicker id="sonic-upload-units" multiple values={unitsInUse} onpick={pickUnit} units={data.spus.map((s) => ({ id: s.id, udi: s.udi, status: s.status }))} />
		</div>
		<div>
			<label for="sonic-notes" class="tron-label">Notes</label>
			<input id="sonic-notes" type="text" bind:value={uploadNotes} class="tron-input w-full" style="min-height: 44px;" placeholder="Anything Unusual" disabled={running} />
		</div>
		{#if upFiles.length}
			<div class="overflow-x-auto">
				<table class="w-full text-sm">
					<thead>
						<tr class="text-left text-xs text-[var(--color-tron-text-secondary)]">
							<th class="px-2 py-1">File</th><th class="px-2 py-1">Unit</th><th class="px-2 py-1">Size</th><th class="px-2 py-1">Status</th>
						</tr>
					</thead>
					<tbody>
						{#each upFiles as f (f.key)}
							<tr class="border-t border-[var(--color-tron-border)]/40 {armedKey === f.key ? 'bg-[var(--color-tron-orange)]/10' : ''}">
								<td class="px-2 py-1 font-mono">{f.file.name}</td>
								<td class="px-2 py-1">
									<span class="font-mono {f.spuId ? 'text-[var(--color-tron-cyan)]' : 'tron-text-muted'}">{f.spuId ? udiOf(f.spuId) : 'No Unit'}</span>
									{#if f.state === 'ready' && !running}
										<button
											type="button"
											onclick={() => armFile(f.key)}
											aria-pressed={armedKey === f.key}
											class="ml-2 rounded border px-2 py-0.5 text-xs {armedKey === f.key
												? 'border-[var(--color-tron-orange)] text-[var(--color-tron-orange)]'
												: 'border-[var(--color-tron-cyan)] text-[var(--color-tron-cyan)]'}"
										>
											Set Unit
										</button>
									{/if}
								</td>
								<td class="px-2 py-1">{mb(f.file.size)}</td>
								<td
									class="px-2 py-1 text-xs {f.state === 'done'
										? 'text-[var(--color-tron-green)]'
										: f.state === 'error' || f.state === 'skip'
											? 'text-[var(--color-tron-red)]'
											: f.state === 'ready'
												? 'tron-text-muted'
												: 'text-[var(--color-tron-orange)]'}"
								>
									{f.msg || (f.state === 'ready' ? (assigned[f.key] ? 'ready' : 'waiting for a unit') : f.state)}
									{#if f.state === 'done' && f.sessionId}<a href="/validation/sonic/{f.sessionId}" class="ml-2 underline">Open</a>{/if}
								</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		{/if}
		<div class="flex flex-wrap gap-3">
			<button
				type="button"
				onclick={runUpload}
				disabled={running || !upReady.length}
				class="flex-1 rounded-lg bg-[var(--color-tron-orange)] px-6 py-3 text-lg font-semibold text-[var(--color-tron-bg-primary)] transition-all hover:bg-[var(--color-tron-orange)]/90 disabled:cursor-not-allowed disabled:opacity-50"
				style="min-height: 44px;"
			>
				{running ? 'Working…' : upReady.length > 1 ? `Store And Analyze ${upReady.length}` : 'Store And Analyze'}
			</button>
			{#if upDone.length >= 2 && !running}
				<button type="button" onclick={compareUploaded} class="rounded-lg bg-[var(--color-tron-cyan)] px-5 py-2 font-semibold text-[var(--color-tron-bg-primary)]" style="min-height: 44px;">
					Compare These {upDone.length}
				</button>
			{/if}
			{#if upFiles.length && !running}
				<button type="button" onclick={clearUpload} class="rounded border border-[var(--color-tron-border)] px-4 text-sm" style="min-height: 44px;">Clear</button>
			{/if}
		</div>
	</div>

	<div class="tron-card p-4">
		<div class="flex flex-wrap items-center gap-3" style="min-height: 44px;">
			<h2 class="tron-heading text-sm font-semibold uppercase tracking-wide">Recordings ({shown.length})</h2>
			<button
				type="button"
				onclick={() => recordingsPanel.toggle()}
				class="rounded border px-4 text-sm font-semibold"
				style="min-height: 44px; min-width: 88px; border-color: var(--color-tron-cyan); color: var(--color-tron-cyan)"
				aria-expanded={!recordingsPanel.hidden}
			>
				{recordingsPanel.hidden ? 'Show' : 'Hide'}
			</button>
		</div>
		{#if !recordingsPanel.hidden}
		<div class="mb-3 flex flex-wrap items-center gap-3">
			<button type="button" onclick={compareSelected} disabled={selectedIds.length < 2} class="ml-auto rounded bg-[var(--color-tron-cyan)] px-3 py-2 text-sm font-semibold text-[var(--color-tron-bg-primary)] disabled:opacity-40" style="min-height: 44px;">
				Compare Selected ({selectedIds.length})
			</button>
		</div>
		{#if data.recent.length === 0}
			<p class="text-sm text-[var(--color-tron-text-secondary)]">None Yet</p>
		{:else}
			<div class="mb-4">
				<UnitPicker id="sonic-recordings-units" filters={false} allLabel="All" value={recUnit} onpick={pickRecUnit} units={recUnits} />
			</div>
			<div class="space-y-3">
				{#each shown as r (r.id)}
					<div class="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-[var(--color-tron-border)]/50 pb-3 text-sm">
						<label class="inline-flex items-center justify-center" style="min-height: 44px; min-width: 44px;">
							<input type="checkbox" bind:checked={selected[r.id]} disabled={r.analysis.state !== 'done'} aria-label={`Select ${r.spuUdi ?? 'Recording'} To Compare`} class="h-5 w-5" />
						</label>
						<span class="font-mono font-semibold tron-text-primary">{when(r.at)}</span>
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
						{#if r.unusable}
							<span class="rounded bg-[var(--color-tron-red)]/15 px-2 py-0.5 text-xs text-[var(--color-tron-red)]" title={r.unusable.reason ?? ''}>Unusable</span>
						{/if}
						{#if r.motion}
							<span class="rounded bg-[var(--color-tron-cyan)]/15 px-2 py-0.5 text-xs text-[var(--color-tron-cyan)]">{r.motion.matched} Of {r.motion.of} Steps Confirmed</span>
							{#each r.motion.problems as problem (problem)}
								<span class="rounded bg-[var(--color-tron-text-secondary)]/15 px-2 py-0.5 text-xs">{problem}</span>
							{/each}
						{/if}
						<span class="tron-text-primary">{r.fileName ?? '—'}</span>
						<span class="tron-text-muted text-xs">{mb(r.size)} · {r.recordedBy ?? '—'}</span>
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
		{/if}
	</div>
</div>

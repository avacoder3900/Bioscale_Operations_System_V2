<script lang="ts">
	import { onDestroy } from 'svelte';
	import { deserialize } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import ScanBox from '$lib/components/receiving/ScanBox.svelte';
	import CameraCapture from '$lib/components/receiving/CameraCapture.svelte';
	import PoPreview from '$lib/components/receiving/PoPreview.svelte';
	import PhoneScanReceiver from '$lib/components/PhoneScanReceiver.svelte';
	import CriticalSignoff from '$lib/components/receiving/CriticalSignoff.svelte';
	import { TronCard, TronButton } from '$lib/components/ui';

	let { data } = $props();

	const isOpen = $derived(data.session.status === 'open');

	let message = $state('');
	let errorText = $state('');
	let busy = $state('');

	// Every change posts to a form action and then reloads the session, so two
	// tablets on one session see each other's work on the next action.
	async function post(action: string, fields: Record<string, string | number | File | File[]>): Promise<boolean> {
		const body = new FormData();
		for (const [key, value] of Object.entries(fields)) {
			if (Array.isArray(value)) for (const f of value) body.append(key, f);
			else body.append(key, value instanceof File ? value : String(value));
		}
		busy = action;
		try {
			const r = await send(action, body);
			message = r.ok ? r.text : '';
			errorText = r.ok ? '' : r.text;
			return r.ok;
		} finally {
			busy = '';
		}
	}

	async function send(action: string, body: FormData): Promise<{ ok: boolean; text: string; poId?: string }> {
		try {
			const res = await fetch(`?/${action}`, { method: 'POST', body, headers: { 'x-sveltekit-action': 'true' } });
			const result = deserialize(await res.text());
			if (result.type === 'success') {
				await invalidateAll();
				return { ok: true, text: String((result.data as any)?.message ?? 'Saved'), poId: (result.data as any)?.poId };
			}
			return {
				ok: false,
				text: result.type === 'failure'
					? String((result.data as any)?.error ?? 'Not saved')
					: result.type === 'error' ? String(result.error?.message ?? 'Not saved') : 'Not saved'
			};
		} catch (err) {
			return { ok: false, text: err instanceof Error ? err.message : 'Not saved' };
		}
	}

	// Per-line inputs, keyed by PO and line
	let received = $state<Record<string, string>>({});
	const key = (poId: string, lineNo: number) => `${poId}:${lineNo}`;
	// The datalist shows "PT-123  Name"; the part number is the first word.
	const pickedPartNumber = (value: string) => value.trim().split(/\s+/)[0] ?? '';

	// Tablet photos are several MB and the server takes about 4 MB per request,
	// so photos are scaled to 2600 px JPEG in the browser before they are sent.
	async function shrink(file: File): Promise<File> {
		if (!file.type.startsWith('image/')) return file;
		try {
			const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
			const scale = Math.min(1, 2600 / Math.max(bitmap.width, bitmap.height));
			const canvas = document.createElement('canvas');
			canvas.width = Math.round(bitmap.width * scale);
			canvas.height = Math.round(bitmap.height * scale);
			canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
			bitmap.close();
			const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
			if (!blob || blob.size >= file.size) return file;
			return new File([blob], file.name.replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg' });
		} catch {
			return file; // a format the browser cannot draw goes up as it is
		}
	}
	async function picked(input: HTMLInputElement): Promise<File[]> {
		const files = [...(input.files ?? [])];
		input.value = '';
		return Promise.all(files.map(shrink));
	}

	let uploadKind = $state<Record<string, string>>({});
	async function upload(poId: string, input: HTMLInputElement, kind: string, lineNo?: number) {
		const files = await picked(input);
		if (!files.length) return;
		await post('upload', { poId, kind, file: files, ...(lineNo ? { lineNo } : {}) });
	}

	// Photograph or upload the paperwork; BIMS reads it into a PO and its lines.
	// Each photo taken is its own read with its own bar, and reads run side by
	// side, so the next PO can be photographed while earlier ones are still being
	// read. Every uploaded file is its own read too; pages of the same PO join
	// one PO record on the server.
	let readKind = $state('po');
	async function readPo(input: HTMLInputElement) {
		const files = await picked(input);
		if (!files.length) return;
		for (const file of files) void readFiles([file], file.name);
	}

	// A read is one request with no progress of its own, so each bar is timed:
	// it fills toward the usual time and slows as it nears the end, and only
	// reaches the end when the answer is actually back.
	const READ_TYPICAL_S = 40;
	type ReadJob = { id: number; label: string; started: number; ended: number | null; ok: boolean; text: string; poId?: string };
	let readJobs = $state<ReadJob[]>([]);
	let readClock = $state(Date.now());
	let readTimer: ReturnType<typeof setInterval> | null = null;
	let readCount = 0;
	let photoCount = 0;
	const readsRunning = $derived(readJobs.filter((j) => j.ended === null).length);
	const jobSeconds = (j: ReadJob) => Math.max(0, ((j.ended ?? readClock) - j.started) / 1000);
	const jobPercent = (j: ReadJob) =>
		j.ended !== null ? 100 : Math.min(95, Math.round(100 * (1 - Math.exp(-jobSeconds(j) / (READ_TYPICAL_S / 2.2)))));
	const jobStage = (j: ReadJob) =>
		j.ended !== null ? (j.ok ? 'Done' : 'Not Read')
			: jobSeconds(j) < 3 ? 'Sending' : jobSeconds(j) < READ_TYPICAL_S ? 'Reading PO' : 'Still Reading, Longer Than Usual';

	async function readFiles(files: File[], label: string) {
		const id = ++readCount;
		readJobs.push({ id, label, started: Date.now(), ended: null, ok: false, text: '' });
		readClock = Date.now();
		readTimer ??= setInterval(() => (readClock = Date.now()), 250);
		const body = new FormData();
		body.append('kind', readKind);
		for (const f of files) body.append('file', f);
		const r = await send('readPo', body);
		const job = readJobs.find((j) => j.id === id);
		if (job) {
			job.ended = Date.now();
			job.ok = r.ok;
			job.text = r.text;
			job.poId = r.poId;
		}
		if (readTimer && !readJobs.some((j) => j.ended === null)) {
			clearInterval(readTimer);
			readTimer = null;
		}
	}
	// A photo taken in the phone app (Scan tab) while this page listens. The
	// phone sends it to the reader itself; this page shows the same progress bar.
	let phoneListening = $state(false);
	const phoneJobs: number[] = [];
	function phonePhoto(phase: 'start' | 'end', result: { ok: boolean; text: string; poId?: string }) {
		if (phase === 'start') {
			const id = ++readCount;
			phoneJobs.push(id);
			readJobs.push({ id, label: `Phone Photo ${++photoCount}`, started: Date.now(), ended: null, ok: false, text: '' });
			readClock = Date.now();
			readTimer ??= setInterval(() => (readClock = Date.now()), 250);
			return;
		}
		const job = readJobs.find((j) => j.id === phoneJobs.shift());
		if (job) {
			job.ended = Date.now();
			job.ok = result.ok;
			job.text = result.text;
			job.poId = result.poId;
		}
		if (readTimer && !readJobs.some((j) => j.ended === null)) {
			clearInterval(readTimer);
			readTimer = null;
		}
	}

	async function readPhoto(photo: File) {
		const label = `Photo ${++photoCount}`;
		void readFiles([await shrink(photo)], label);
	}
	onDestroy(() => { if (readTimer) clearInterval(readTimer); });

	// Corrections to what was read or typed
	type PoEdit = { poNumber: string; supplierName: string };
	type LineEdit = { partPick: string; supplierPartNumber: string; description: string; qtyOrdered: string; uom: string; unitsPerPack: string };
	let poEdit = $state<Record<string, PoEdit | undefined>>({});
	let lineEdit = $state<Record<string, LineEdit | undefined>>({});
	function openLineEdit(k: string, line: any) {
		lineEdit[k] = {
			partPick: line.matched ? `${line.partNumber}  ${line.partName}` : '',
			supplierPartNumber: line.supplierPartNumber, description: line.description,
			qtyOrdered: String(line.qtyOrdered), uom: line.uom, unitsPerPack: String(line.unitsPerPack)
		};
	}
	// The field names inside an "Unclear On Paper: Quantity, Units Per Pack" flag.
	function unclearFields(line: any): string[] {
		const flag = (line.flags as string[]).find((f) => f.startsWith('Unclear On Paper'));
		return flag ? flag.slice(flag.indexOf(':') + 1).split(',').map((x) => x.trim()) : [];
	}
	const unsure = 'ring-2 ring-yellow-400';

	// Test mode only: a made-up sticker code, so the flow can be walked through
	// with no scanner and no stickers. Never offered on a live session.
	function randomTestBarcode(): string {
		const bytes = crypto.getRandomValues(new Uint8Array(4));
		return 'TEST-' + [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
	}

	// Critical parts: the quantity is confirmed by two sign-offs, not by one button.
	let signing = $state<{ poId: string; lineNo: number; stage: 'operator' | 'manager'; qty: string } | null>(null);
	const signingPo = $derived(signing ? data.pos.find((p: any) => p.id === signing!.poId) : null);
	const signingLine = $derived(signingPo && signing ? signingPo.lines.find((l: any) => l.lineNo === signing!.lineNo) : null);
	// A manager signs from their own login when they are an admin and not the
	// operator who signed first; otherwise a manager's badge is scanned. A test
	// is one person, so there the same admin may give both.
	const signingNeedsBadge = $derived(
		!!signing && signing.stage === 'manager'
		&& !(data.isAdmin && (data.test || signingLine?.operatorSignoff?.by !== data.username)));
	function openSignoff(poId: string, lineNo: number, stage: 'operator' | 'manager', qty: string) {
		message = '';
		errorText = '';
		signing = { poId, lineNo, stage, qty };
	}
	async function sign(fields: { decision: 'approve' | 'reject'; reason: string; badge: string }): Promise<boolean> {
		if (!signing) return false;
		const ok = await post('signLine', { poId: signing.poId, lineNo: signing.lineNo, stage: signing.stage, qtyReceived: signing.qty, ...fields });
		if (ok) signing = null;
		return ok;
	}
	async function uploadSpec(input: HTMLInputElement) {
		if (!signing) return;
		const files = await picked(input);
		if (!files.length) return;
		await post('specUpload', { poId: signing.poId, lineNo: signing.lineNo, file: files });
	}
	function signedAt(d: string | null): string {
		return d ? new Date(d).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';
	}

	// The preview opens by itself under a finished read, and on demand on the PO.
	let previewOpen = $state<Record<string, boolean>>({});
	const readPoOf = (job: ReadJob) => (job.poId ? data.pos.find((p: any) => p.id === job.poId) : undefined);
	// Two photos of one PO finish as two reads: only the latest shows the preview.
	const showsPreview = (job: ReadJob) => !readJobs.some((j) => j.id > job.id && j.poId === job.poId);

	let voidReason = $state('');

	// The last step: the receiver reads exactly what will be written to inventory, then confirms it.
	let reviewing = $state(false);
	const write = $derived(data.inventoryWrite);
	const writeAdds = $derived((write?.rows ?? []).filter((r: any) => r.adds));
	const writeUnits = $derived(writeAdds.reduce((sum: number, r: any) => sum + Number(r.quantity ?? 0), 0));
	async function confirmWrite() {
		if (!write) return;
		if (await post('close', { reviewed: write.signature })) reviewing = false;
	}

	const kindLabel: Record<string, string> = { po: 'PO', packing_slip: 'Packing Slip', coc: 'COC', other: 'Other' };
	const statusLabel: Record<string, string> = {
		expected: 'Expected', confirmed: 'Confirmed', lot_issued: 'Lot Issued', rejected: 'Rejected',
		open: 'Open', closed: 'Closed', voided: 'Voided', received_partial: 'Received Partial', received_complete: 'Received Complete'
	};
	function when(d: string | null): string {
		return d ? new Date(d).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';
	}
</script>

<svelte:head>
	<title>{data.session.sessionNumber}</title>
</svelte:head>

{#if signing && signingPo && signingLine && isOpen}
	<CriticalSignoff
		stage={signing.stage}
		poNumber={signingPo.poNumber}
		line={signingLine}
		qty={signing.qty}
		needBadge={signingNeedsBadge}
		{errorText}
		onSign={sign}
		onUploadSpec={uploadSpec}
		onClose={() => { signing = null; errorText = ''; }}
	/>
{/if}

<PhoneScanReceiver bind:on={phoneListening} onPhoto={phonePhoto} />

<datalist id="rog-parts">
	{#each data.parts as p (p.partNumber)}
		<option value="{p.partNumber}  {p.name}"></option>
	{/each}
</datalist>
<datalist id="rog-suppliers">
	{#each data.suppliers as s (s)}
		<option value={s}></option>
	{/each}
</datalist>

<div class="mx-auto max-w-5xl space-y-4 px-3 py-4 sm:px-4 sm:py-6">
	{#if data.test}
		<div class="rounded border-2 border-yellow-400 bg-yellow-400/10 px-4 py-3 text-sm font-semibold text-yellow-300">
			Test Mode · Nothing Here Reaches Inventory Or Real Lots
		</div>
	{/if}
	<div class="flex flex-wrap items-center justify-between gap-3">
		<div>
			<a href={data.base} class="text-sm text-[var(--color-tron-cyan)] hover:underline">&larr; {data.test ? 'Test Receiving Sessions' : 'Receiving Sessions'}</a>
			<h1 class="mt-1 font-mono text-xl font-bold text-[var(--color-tron-text)]">{data.session.sessionNumber}</h1>
			<p class="text-xs text-[var(--color-tron-text-secondary)]">
				{statusLabel[data.session.status]} · {data.session.openedBy} · {when(data.session.openedAt)}
				{#if data.session.closedAt} · Closed {when(data.session.closedAt)} {data.session.closedBy}{/if}
			</p>
		</div>
		{#if isOpen}
			<TronButton
				variant="primary"
				class="min-h-[48px] px-6 text-base"
				disabled={data.closeBlockers.length > 0 || busy === 'close' || reviewing}
				onclick={() => { reviewing = true; message = ''; errorText = ''; }}
			>
				Review Inventory Write
			</TronButton>
		{/if}
	</div>

	{#if message || errorText}
		<div
			class="sticky top-2 z-10 rounded border px-4 py-3 text-sm {errorText
				? 'border-red-500/40 bg-red-950 text-red-300'
				: 'border-green-500/40 bg-green-950 text-green-300'}"
			role="status"
		>
			{errorText || message}
		</div>
	{/if}

	{#if write && (write.done || (reviewing && isOpen && data.closeBlockers.length === 0))}
		<TronCard>
			<div class="mb-3 flex flex-wrap items-center justify-between gap-2">
				<h2 class="text-sm font-semibold text-[var(--color-tron-text)]">
					{write.posted ? 'Inventory Write' : 'Test Inventory Write'}
				</h2>
				{#if write.done}
					<span class="inline-flex items-center gap-1.5 rounded-full border border-green-400/50 bg-green-400/10 px-3 py-1 text-xs font-semibold text-green-300">
						<svg viewBox="0 0 20 20" class="h-4 w-4" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true"><path d="M4 10.5l4 4 8-9" stroke-linecap="round" stroke-linejoin="round" /></svg>
						{write.posted ? 'Written To Inventory' : 'Test Confirmed, Nothing Written'} · {write.by} · {when(write.at)}
					</span>
				{:else}
					<span class="text-xs font-semibold text-yellow-300">{write.posted ? 'Not Written Yet' : 'Test, Nothing Will Be Written'}</span>
				{/if}
			</div>
			<div class="overflow-x-auto">
				<table class="w-full text-left text-sm">
					<thead class="text-xs text-[var(--color-tron-text-secondary)]">
						<tr>
							<th class="py-1 pr-3 font-semibold">Lot</th>
							<th class="py-1 pr-3 font-semibold">PO Line</th>
							<th class="py-1 pr-3 font-semibold">Part</th>
							<th class="py-1 pr-3 text-right font-semibold">Quantity</th>
							<th class="py-1 pr-3 text-right font-semibold">{write.done ? 'Stock Before' : 'Stock Now'}</th>
							<th class="py-1 text-right font-semibold">Stock After</th>
						</tr>
					</thead>
					<tbody>
						{#each write.rows as row (row.lotNumber + row.lotBarcode)}
							<tr class="border-t border-[var(--color-tron-border)]/40 {row.adds ? '' : 'text-red-300'}">
								<td class="py-1.5 pr-3 font-mono text-xs">{row.lotNumber}</td>
								<td class="py-1.5 pr-3 text-xs">{row.poNumber}{row.lineNo ? ` · ${row.lineNo}` : ''}</td>
								<td class="py-1.5 pr-3">
									<span class="font-mono text-[var(--color-tron-cyan)]">{row.partNumber}</span>
									<span class="ml-1 text-xs text-[var(--color-tron-text-secondary)]">{row.partName}</span>
								</td>
								<td class="py-1.5 pr-3 text-right font-mono font-semibold">
									{row.adds ? `+${row.quantity}` : 'Rejected, Not Added'}
								</td>
								<td class="py-1.5 pr-3 text-right font-mono">{row.stockBefore ?? ''}</td>
								<td class="py-1.5 text-right font-mono font-semibold {row.adds ? 'text-green-300' : ''}">{row.stockAfter ?? ''}</td>
							</tr>
						{:else}
							<tr><td colspan="6" class="py-2 text-[var(--color-tron-text-secondary)]">No Lots In This Session</td></tr>
						{/each}
					</tbody>
				</table>
			</div>
			<p class="mt-3 text-sm font-semibold text-[var(--color-tron-text)]">
				{writeAdds.length} {writeAdds.length === 1 ? 'Lot' : 'Lots'} · {writeUnits} Units
			</p>
			{#if !write.done}
				<div class="mt-3 flex flex-wrap gap-3">
					<TronButton variant="primary" class="min-h-[48px] px-6 text-base" disabled={busy === 'close'} onclick={confirmWrite}>
						{busy === 'close' ? 'Writing' : write.posted ? 'Confirm Inventory Write' : 'Confirm Test Inventory Write'}
					</TronButton>
					<TronButton variant="default" class="min-h-[48px] px-6 text-base" disabled={busy === 'close'} onclick={() => (reviewing = false)}>
						Back To Session
					</TronButton>
				</div>
			{/if}
		</TronCard>
	{/if}

	{#if isOpen && data.closeBlockers.length && data.pos.length}
		<TronCard>
			<h2 class="mb-2 text-sm font-semibold text-[var(--color-tron-text)]">Before Close</h2>
			<ul class="space-y-1 text-sm text-yellow-300">
				{#each data.closeBlockers as b (b)}
					<li>{b}</li>
				{/each}
			</ul>
		</TronCard>
	{/if}

	{#if isOpen}
		<TronCard>
			<h2 class="mb-3 text-sm font-semibold text-[var(--color-tron-text)]">Read PO From Paperwork</h2>
			<div class="flex flex-wrap items-center gap-3">
				<select class="tron-input min-h-[48px] text-sm" bind:value={readKind} aria-label="Paperwork Type">
					<option value="po">Purchase Order</option>
					<option value="packing_slip">Packing Slip</option>
				</select>
				<CameraCapture label="Take Photo" onCapture={readPhoto} />
				<button
					type="button"
					class="flex min-h-[48px] items-center gap-2 rounded-lg border px-6 text-base font-semibold {phoneListening
						? 'border-[var(--color-tron-cyan)] bg-[var(--color-tron-cyan)] text-black'
						: 'tron-button'}"
					aria-pressed={phoneListening}
					onclick={() => (phoneListening = !phoneListening)}
				>
					{#if phoneListening}
						<span class="relative flex h-3 w-3" aria-hidden="true">
							<span class="absolute inline-flex h-full w-full animate-ping rounded-full bg-black/60"></span>
							<span class="relative inline-flex h-3 w-3 rounded-full bg-black"></span>
						</span>
						Listening For Phone Photo
					{:else}
						Photo From Phone
					{/if}
				</button>
				<label class="tron-button flex min-h-[48px] cursor-pointer items-center px-6 text-base">
					Upload Photo Or PDF
					<input type="file" class="hidden" accept="image/*,application/pdf" multiple onchange={(e) => readPo(e.currentTarget)} />
				</label>
				{#if data.test}
					<TronButton class="min-h-[48px]" onclick={() => post('samplePo', { which: '1001' })}>Load Sample PO 1001</TronButton>
					<TronButton class="min-h-[48px]" onclick={() => post('samplePo', { which: '1002' })}>Load Sample PO 1002</TronButton>
				{/if}
			</div>
			{#if readJobs.length}
				<div class="mt-4 space-y-3 rounded border border-[var(--color-tron-cyan)]/40 p-3" role="status" aria-live="polite">
					<div class="text-base font-semibold text-[var(--color-tron-text)]">
						{#if readsRunning > 1}Reading {readsRunning} Photos At The Same Time{:else if readsRunning === 1}Reading 1 Photo{:else}All Reads Finished{/if}
						{#if readJobs.length > readsRunning} · {readJobs.length - readsRunning} Finished{/if}
					</div>
					{#each readJobs as job (job.id)}
						<div>
							<div class="mb-1 flex items-center justify-between gap-3 text-sm {job.ended !== null && !job.ok ? 'text-red-300' : 'text-[var(--color-tron-cyan)]'}">
								<span class="min-w-0 truncate"><span class="font-semibold">{job.label}</span> · {jobStage(job)}</span>
								<span class="shrink-0 font-mono">
									{#if job.ended === null}{Math.floor(jobSeconds(job))} s Of About {READ_TYPICAL_S} s{:else}{Math.round(jobSeconds(job))} s{/if}
								</span>
							</div>
							<div
								class="h-4 w-full overflow-hidden rounded bg-[var(--color-tron-border)]"
								role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow={jobPercent(job)} aria-label="{job.label} Read"
							>
								<div
									class="h-full rounded transition-[width] duration-300 ease-linear {job.ended !== null && !job.ok ? 'bg-red-500' : job.ended !== null ? 'bg-green-500' : 'bg-[var(--color-tron-cyan)]'}"
									style="width: {jobPercent(job)}%"
								></div>
							</div>
							{#if job.text}
								<div class="mt-1 text-sm {job.ok ? 'text-green-300' : 'text-red-300'}">{job.text}</div>
							{/if}
							{#if readPoOf(job) && showsPreview(job)}
								<PoPreview po={readPoOf(job)} />
							{/if}
						</div>
					{/each}
					{#if readJobs.length > readsRunning}
						<TronButton size="sm" onclick={() => (readJobs = readJobs.filter((j) => j.ended === null))}>Clear Finished Reads</TronButton>
					{/if}
				</div>
			{/if}
		</TronCard>
	{/if}

	{#each data.pos as po (po.id)}
		<TronCard>
			<div class="flex flex-wrap items-start justify-between gap-3">
				<div>
					<a href="{data.base}/po/{po.id}" class="font-mono text-lg font-bold text-[var(--color-tron-cyan)] hover:underline">PO {po.poNumber}</a>
					<div class="text-sm text-[var(--color-tron-text)]">{po.supplierName}</div>
					{#if po.fromDocument}
						<div class="text-xs font-semibold text-yellow-300">Read From Paperwork{#if po.readSeconds !== null} In {po.readSeconds} s{/if} · Check Every Line{#if po.unreadable} · {po.unreadable}{/if}</div>
					{/if}
					<div class="text-xs text-[var(--color-tron-text-secondary)]">
						{po.lines.filter((l: any) => l.status === 'lot_issued').length} Of {po.lines.length} Lines Received
					</div>
					{#if po.lines.some((l: any) => l.flags.length)}
						<div class="mt-1 inline-block rounded bg-yellow-400 px-2 py-0.5 text-xs font-bold text-black">
							⚠ {po.lines.filter((l: any) => l.flags.length).length} Lines Flagged To Check
						</div>
					{/if}
				</div>
				<div class="w-full sm:w-72">
					{#if po.poBarcode}
						<div class="text-xs font-semibold text-[var(--color-tron-text-secondary)]">PO Barcode</div>
						<div class="font-mono text-sm text-[var(--color-tron-text)]">{po.poBarcode}</div>
					{:else if isOpen}
						<ScanBox label="Scan PO Barcode" onScan={async (code) => { await post('poBarcode', { poId: po.id, code }); }} testCode={data.test ? randomTestBarcode : undefined} />
					{/if}
				</div>
			</div>

			{#if isOpen}
				{@const pe = poEdit[po.id]}
				{#if pe}
					<form class="mt-3 grid gap-3 sm:grid-cols-3" onsubmit={async (e) => { e.preventDefault(); if (await post('editPo', { poId: po.id, ...pe })) poEdit[po.id] = undefined; }}>
						<label class="block">
							<span class="mb-1 block text-xs font-semibold text-[var(--color-tron-text-secondary)]">PO Number</span>
							<input class="tron-input min-h-[44px] w-full font-mono text-sm" bind:value={pe.poNumber} autocomplete="off" />
						</label>
						<label class="block">
							<span class="mb-1 block text-xs font-semibold text-[var(--color-tron-text-secondary)]">Supplier</span>
							<input class="tron-input min-h-[44px] w-full text-sm" list="rog-suppliers" bind:value={pe.supplierName} autocomplete="off" />
						</label>
						<div class="flex items-end gap-2">
							<TronButton type="submit" variant="primary" class="min-h-[44px]">Save PO</TronButton>
							<TronButton class="min-h-[44px]" onclick={() => (poEdit[po.id] = undefined)}>Cancel</TronButton>
						</div>
					</form>
				{:else}
					<TronButton variant="ghost" class="mt-2 min-h-[44px] text-xs" onclick={() => (poEdit[po.id] = { poNumber: po.poNumber, supplierName: po.supplierName })}>Edit PO</TronButton>
				{/if}
			{/if}

			<div class="mt-3 flex flex-wrap items-center gap-2">
				{#each po.documents.filter((d: any) => !d.lineNo) as d (d.id)}
					<a href={d.fileUrl} target="_blank" rel="noopener" class="rounded border border-[var(--color-tron-border)] px-2 py-1 text-xs text-[var(--color-tron-cyan)] hover:underline">
						{kindLabel[d.kind]} · {d.fileName}
					</a>
				{/each}
				{#if isOpen}
					<select class="tron-input min-h-[44px] text-sm" bind:value={() => uploadKind[po.id] ?? 'po', (v) => (uploadKind[po.id] = v)} aria-label="Document Type">
						<option value="po">PO</option>
						<option value="packing_slip">Packing Slip</option>
						<option value="coc">COC</option>
						<option value="other">Other</option>
					</select>
					<label class="tron-button flex min-h-[44px] cursor-pointer items-center px-4 text-sm">
						Add Document
						<input
							type="file"
							class="hidden"
							accept="image/*,application/pdf"
							multiple
							onchange={(e) => upload(po.id, e.currentTarget, uploadKind[po.id] ?? 'po')}
						/>
					</label>
				{/if}
			</div>

			<TronButton class="mt-3 min-h-[44px]" onclick={() => (previewOpen[po.id] = !previewOpen[po.id])}>{previewOpen[po.id] ? 'Hide PO Preview' : 'Show PO Preview'}</TronButton>
			{#if previewOpen[po.id]}
				<PoPreview {po} />
			{/if}

			{#each po.leftOff as miss (miss.position)}
				<div class="mt-3 rounded border-l-4 border-red-400 bg-red-400/10 p-3 text-sm text-red-200">
					<span class="font-bold">⚠ Printed Line {miss.position} Is Not On This PO.</span> <span class="font-semibold">Reader:</span> {miss.reason}
				</div>
			{/each}

			<div class="mt-4 space-y-3">
				{#each po.lines as line (line.lineNo)}
					{@const k = key(po.id, line.lineNo)}
					<div id="line-{po.id}-{line.lineNo}" class="scroll-mt-24 rounded border p-3 {line.flags.length ? 'border-l-4 border-yellow-400 bg-yellow-400/5' : line.status === 'confirmed' || line.status === 'lot_issued' ? 'border-l-4 border-green-400 bg-green-400/5' : 'border-[var(--color-tron-border)]'}">
						{#if line.flags.length}
							<div class="mb-2 flex flex-wrap items-center gap-2">
								{#each line.flags as flag (flag)}
									<span class="rounded bg-yellow-400 px-2 py-1 text-xs font-bold text-black">⚠ {flag}</span>
								{/each}
								{#if isOpen && !line.lot}
									<TronButton variant="primary" class="min-h-[44px] text-xs" onclick={() => openLineEdit(k, line)}>Correct Line</TronButton>
								{/if}
								{#if isOpen && line.canClearFlags}
									<TronButton class="min-h-[44px] text-xs" onclick={() => post('checkLine', { poId: po.id, lineNo: line.lineNo })}>Mark Checked</TronButton>
								{/if}
							</div>
						{/if}
						{#if line.readNote && !line.lot}
							<p class="mb-2 text-sm text-yellow-200"><span class="font-semibold">Reader:</span> {line.readNote}</p>
						{/if}
						{#if lineEdit[k] && isOpen && !line.lot}
							{@const le = lineEdit[k]!}
							{@const uf = unclearFields(line)}
							<form class="mt-3 grid grid-cols-2 gap-3 border-t border-[var(--color-tron-border)] pt-3 sm:grid-cols-6" onsubmit={async (e) => {
								e.preventDefault();
								const { partPick, ...fields } = le;
								if (await post('editLine', { poId: po.id, lineNo: line.lineNo, partNumber: pickedPartNumber(partPick), ...fields })) { lineEdit[k] = undefined; received[k] = le.qtyOrdered; }
							}}>
								<label class="col-span-2 block sm:col-span-6">
									<span class="mb-1 block text-xs font-semibold text-[var(--color-tron-text-secondary)]">BIMS Part</span>
									<input class="tron-input min-h-[44px] w-full text-sm {line.matched ? '' : unsure}" list="rog-parts" bind:value={le.partPick} autocomplete="off" />
								</label>
								<label class="col-span-2 block">
									<span class="mb-1 block text-xs font-semibold text-[var(--color-tron-text-secondary)]">Supplier P/N</span>
									<input class="tron-input min-h-[44px] w-full font-mono text-sm {uf.includes('Supplier P/N') ? unsure : ''}" bind:value={le.supplierPartNumber} autocomplete="off" />
								</label>
								<label class="col-span-2 block sm:col-span-4">
									<span class="mb-1 block text-xs font-semibold text-[var(--color-tron-text-secondary)]">Description</span>
									<input class="tron-input min-h-[44px] w-full text-sm {uf.includes('Description') ? unsure : ''}" bind:value={le.description} autocomplete="off" />
								</label>
								<label class="block">
									<span class="mb-1 block text-xs font-semibold text-[var(--color-tron-text-secondary)]">Quantity Ordered</span>
									<input class="tron-input min-h-[44px] w-full font-mono text-sm {uf.includes('Quantity') ? unsure : ''}" type="number" min="0" step="any" inputmode="decimal" bind:value={le.qtyOrdered} />
								</label>
								<label class="block">
									<span class="mb-1 block text-xs font-semibold text-[var(--color-tron-text-secondary)]">Unit</span>
									<input class="tron-input min-h-[44px] w-full text-sm {uf.includes('Unit') ? unsure : ''}" bind:value={le.uom} autocomplete="off" />
								</label>
								<label class="block">
									<span class="mb-1 block text-xs font-semibold text-[var(--color-tron-text-secondary)]">Units Per Pack</span>
									<input class="tron-input min-h-[44px] w-full font-mono text-sm {uf.includes('Units Per Pack') ? unsure : ''}" type="number" min="1" step="any" inputmode="decimal" bind:value={le.unitsPerPack} />
								</label>
								<div class="col-span-2 flex items-end gap-2 sm:col-span-3">
									<TronButton type="submit" variant="primary" class="min-h-[44px]">Save Line</TronButton>
									<TronButton class="min-h-[44px]" onclick={() => (lineEdit[k] = undefined)}>Cancel</TronButton>
								</div>
							</form>
						{/if}
						<div class="flex flex-wrap items-start justify-between gap-2">
							<div class="min-w-0">
								<div class="text-xs text-[var(--color-tron-text-secondary)]">
									Line {line.lineNo} · {statusLabel[line.status]}
									{#if line.supplierPartNumber} · Supplier P/N <span class="font-mono">{line.supplierPartNumber}</span>{/if}
								</div>
								{#if line.matched}
									<div class="text-sm">
										<span class="font-mono text-[var(--color-tron-cyan)]">{line.partNumber}</span>
										<span class="ml-2 text-[var(--color-tron-text)]">{line.partName}</span>
										{#if line.critical}
											<span class="ml-2 rounded border border-fuchsia-400 px-1.5 py-0.5 text-xs font-bold text-fuchsia-300">Critical Part</span>
										{/if}
									</div>
								{:else}
									<div class="text-sm font-semibold text-yellow-300">No BIMS Part Yet</div>
								{/if}
								{#if line.description}
									<div class="text-xs text-[var(--color-tron-text-secondary)]">{line.description}</div>
								{/if}
							</div>
							<div class="text-right text-sm text-[var(--color-tron-text)]">
								<div class={line.qtyOrdered > 0 ? '' : 'font-semibold text-yellow-300'}>Ordered <span class="font-mono">{line.qtyOrdered}</span> {line.uom}{#if line.unitsPerPack > 1} × <span class="font-mono">{line.unitsPerPack}</span>{/if}</div>
								{#if line.qtyReceived !== null}
									{#if line.status === 'confirmed' || line.status === 'lot_issued'}
										<div class="mb-1 inline-flex items-center gap-1 rounded bg-green-500 px-2 py-1 text-xs font-bold text-black">
											<svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 10.5l4 4 8-9" /></svg>
											Quantity Confirmed
										</div>
									{/if}
									<div>
										Received <span class="font-mono">{line.qtyReceived}</span>
										{#if line.variance}
											<span class="ml-1 rounded bg-yellow-500/20 px-1.5 py-0.5 font-mono text-xs text-yellow-300">{line.variance > 0 ? '+' : ''}{line.variance}</span>
										{/if}
									</div>
								{/if}
							</div>
						</div>

						{#if line.operatorSignoff}
							<div class="mt-3 space-y-1 text-sm">
								{#each [{ role: 'Operator', sig: line.operatorSignoff }, { role: 'Manager', sig: line.managerSignoff }] as { role, sig } (role)}
									{#if sig}
										<div class={sig.decision === 'approved' ? 'text-green-300' : 'font-semibold text-red-300'}>
											{role} {sig.decision === 'approved' ? 'Approved' : 'Rejected'} · {sig.by}{#if sig.via === 'badge'} · Badge{/if} · {signedAt(sig.at)}{#if sig.reason} · {sig.reason}{/if}
										</div>
									{/if}
								{/each}
							</div>
						{/if}
						{#if isOpen && !line.lot && line.critical && line.signoffState === 'awaiting_manager'}
							<div class="mt-3 flex flex-wrap items-center gap-3">
								<span class="rounded bg-yellow-400 px-2 py-1 text-xs font-bold text-black">⚠ Awaiting Manager Sign-Off</span>
								<TronButton variant="primary" class="min-h-[44px]" onclick={() => openSignoff(po.id, line.lineNo, 'manager', String(line.qtyReceived ?? ''))}>Manager Sign-Off</TronButton>
							</div>
						{/if}
						{#if isOpen && !line.lot && !(line.critical && line.signoffState !== 'none') && line.status !== 'rejected'}
							<div class="mt-3 grid gap-3 sm:grid-cols-2">
								<div class="flex items-end gap-2">
									<label class="block flex-1">
										<span class="mb-1 block text-xs font-semibold text-[var(--color-tron-text-secondary)]">Quantity Received ({line.uom})</span>
										<input
											class="tron-input min-h-[44px] w-full font-mono text-base"
											type="number" min="0" step="any" inputmode="decimal"
											bind:value={() => received[k] ?? String(line.qtyReceived ?? line.qtyOrdered), (v) => (received[k] = String(v ?? ''))}
										/>
									</label>
									<TronButton variant={line.status === 'confirmed' ? 'default' : 'primary'} class="min-h-[44px]" onclick={() => {
										const qty = received[k] ?? String(line.qtyReceived ?? line.qtyOrdered);
										if (line.critical) openSignoff(po.id, line.lineNo, 'operator', qty);
										else void post('confirmLine', { poId: po.id, lineNo: line.lineNo, qtyReceived: qty });
									}}>{line.status === 'confirmed' ? 'Change Quantity' : 'Confirm Quantity'}</TronButton>
								</div>
							</div>
						{/if}
						{#if isOpen && !line.lot}
							<div class="mt-3 flex flex-wrap items-end justify-between gap-3">
								<!-- Always shown. Scanning before the line is matched and confirmed is refused with the reason. -->
								<ScanBox class="w-full sm:w-80" label={line.status === 'rejected' ? 'Scan Rejected Lot Barcode' : 'Scan Lot Barcode'} onScan={async (code) => { await post('scanLine', { poId: po.id, lineNo: line.lineNo, code }); }} testCode={data.test ? randomTestBarcode : undefined} />
								<div class="flex gap-2">
									<TronButton size="sm" class="!border !border-[var(--color-tron-cyan)]/70 !px-3 !py-1.5" onclick={() => openLineEdit(k, line)}>Edit Line</TronButton>
									<TronButton size="sm" class="!border !border-red-400/70 !px-3 !py-1.5 !text-red-300" onclick={() => post('removeLine', { poId: po.id, lineNo: line.lineNo })}>Remove Line</TronButton>
								</div>
							</div>
						{/if}

						{#if line.lot}
							<div class="mt-3 rounded bg-[var(--color-tron-cyan)]/10 p-3">
								<div class="flex flex-wrap items-center justify-between gap-2 text-sm">
									{#if data.test}
										<span class="font-mono font-semibold text-[var(--color-tron-cyan)]">{line.lot.lotNumber || 'Lot From An Earlier Session'}</span>
									{:else}
										<a href="/parts/accession/{line.lot.id}" class="font-mono font-semibold text-[var(--color-tron-cyan)] hover:underline">
											{line.lot.lotNumber || 'Lot From An Earlier Session'}
										</a>
									{/if}
									{#if line.lot.status === 'rejected'}
										<span class="rounded bg-red-500 px-2 py-1 text-xs font-bold text-white">Rejected · Not In Inventory</span>
									{/if}
									{#if line.lot.inThisSession}
										<span class="font-mono text-xs text-[var(--color-tron-text-secondary)]">{line.lot.lotBarcode}</span>
										<span class="text-[var(--color-tron-text)]">Quantity <span class="font-mono">{line.lot.quantity}</span></span>
									{/if}
								</div>
							</div>
						{/if}

						<div class="mt-3 flex flex-wrap items-center gap-2">
							{#each po.documents.filter((d: any) => d.lineNo === line.lineNo) as d (d.id)}
								<a href={d.fileUrl} target="_blank" rel="noopener" class="rounded border border-[var(--color-tron-border)] px-2 py-1 text-xs text-[var(--color-tron-cyan)] hover:underline">
									{kindLabel[d.kind]} · {d.fileName}
								</a>
							{/each}
							{#if isOpen}
								<label class="tron-button flex min-h-[44px] cursor-pointer items-center px-4 text-xs">
									Add Line COC
									<input
										type="file" class="hidden" accept="image/*,application/pdf" multiple
										onchange={(e) => upload(po.id, e.currentTarget, 'coc', line.lineNo)}
									/>
								</label>
							{/if}
						</div>
					</div>
				{/each}
			</div>
		</TronCard>
	{:else}
		<TronCard>
			<p class="text-sm text-[var(--color-tron-text-secondary)]">No purchase orders</p>
		</TronCard>
	{/each}

	{#if isOpen}
		{#if !data.pos.some((po: any) => po.lines.some((l: any) => l.lot?.inThisSession))}
			<TronCard>
				<h2 class="mb-3 text-sm font-semibold text-[var(--color-tron-text)]">Void Session</h2>
				<div class="flex flex-wrap items-end gap-3">
					<label class="block min-w-0 flex-1">
						<span class="mb-1 block text-xs font-semibold text-[var(--color-tron-text-secondary)]">Reason</span>
						<input class="tron-input min-h-[44px] w-full text-sm" bind:value={voidReason} autocomplete="off" />
					</label>
					<TronButton variant="danger" class="min-h-[44px]" disabled={!voidReason.trim()} onclick={() => post('void', { reason: voidReason })}>Void Session</TronButton>
				</div>
			</TronCard>
		{/if}
	{/if}
</div>

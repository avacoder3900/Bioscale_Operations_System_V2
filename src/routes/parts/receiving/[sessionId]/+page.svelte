<script lang="ts">
	import { deserialize } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import ScanBox from '$lib/components/receiving/ScanBox.svelte';
	import RogAddLineForm from '$lib/components/receiving/RogAddLineForm.svelte';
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
			const res = await fetch(`?/${action}`, { method: 'POST', body, headers: { 'x-sveltekit-action': 'true' } });
			const result = deserialize(await res.text());
			if (result.type === 'success') {
				message = String((result.data as any)?.message ?? 'Saved');
				errorText = '';
				await invalidateAll();
				return true;
			}
			message = '';
			errorText = result.type === 'failure'
				? String((result.data as any)?.error ?? 'Not saved')
				: result.type === 'error' ? String(result.error?.message ?? 'Not saved') : 'Not saved';
			return false;
		} catch (err) {
			message = '';
			errorText = err instanceof Error ? err.message : 'Not saved';
			return false;
		} finally {
			busy = '';
		}
	}

	// Add PO
	let poNumber = $state('');
	let supplierName = $state('');
	async function addPo() {
		if (await post('addPo', { poNumber, supplierName })) {
			poNumber = '';
			supplierName = '';
		}
	}

	// Per-line inputs, keyed by PO and line
	let received = $state<Record<string, string>>({});
	let partPick = $state<Record<string, string>>({});
	let locationPick = $state<Record<string, string>>({});
	const key = (poId: string, lineNo: number) => `${poId}:${lineNo}`;
	// The datalist shows "PT-123  Name"; the part number is the first word.
	const pickedPartNumber = (value: string) => value.trim().split(/\s+/)[0] ?? '';

	let uploadKind = $state<Record<string, string>>({});
	async function upload(poId: string, input: HTMLInputElement, kind: string, lineNo?: number) {
		const files = [...(input.files ?? [])];
		input.value = '';
		if (!files.length) return;
		await post('upload', { poId, kind, file: files, ...(lineNo ? { lineNo } : {}) });
	}

	let voidReason = $state('');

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
<datalist id="rog-locations">
	{#each data.locations as l (l)}
		<option value={l}></option>
	{/each}
</datalist>

<div class="mx-auto max-w-5xl space-y-4 px-3 py-4 sm:px-4 sm:py-6">
	<div class="flex flex-wrap items-center justify-between gap-3">
		<div>
			<a href="/parts/receiving" class="text-sm text-[var(--color-tron-cyan)] hover:underline">&larr; Receiving Sessions</a>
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
				disabled={data.closeBlockers.length > 0 || busy === 'close'}
				onclick={() => post('close', {})}
			>
				Close Session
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

	{#each data.pos as po (po.id)}
		<TronCard>
			<div class="flex flex-wrap items-start justify-between gap-3">
				<div>
					<a href="/parts/receiving/po/{po.id}" class="font-mono text-lg font-bold text-[var(--color-tron-cyan)] hover:underline">PO {po.poNumber}</a>
					<div class="text-sm text-[var(--color-tron-text)]">{po.supplierName}</div>
					<div class="text-xs text-[var(--color-tron-text-secondary)]">
						{po.lines.filter((l: any) => l.status === 'lot_issued').length} Of {po.lines.length} Lines Received
					</div>
				</div>
				<div class="w-full sm:w-72">
					{#if po.poBarcode}
						<div class="text-xs font-semibold text-[var(--color-tron-text-secondary)]">PO Barcode</div>
						<div class="font-mono text-sm text-[var(--color-tron-text)]">{po.poBarcode}</div>
					{:else if isOpen}
						<ScanBox label="Scan PO Barcode" onScan={async (code) => { await post('poBarcode', { poId: po.id, code }); }} />
					{/if}
				</div>
			</div>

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

			<div class="mt-4 space-y-3">
				{#each po.lines as line (line.lineNo)}
					{@const k = key(po.id, line.lineNo)}
					<div class="rounded border border-[var(--color-tron-border)] p-3">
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
									</div>
								{:else}
									<div class="text-sm font-semibold text-yellow-300">Part Not Matched</div>
								{/if}
								{#if line.description}
									<div class="text-xs text-[var(--color-tron-text-secondary)]">{line.description}</div>
								{/if}
							</div>
							<div class="text-right text-sm text-[var(--color-tron-text)]">
								<div>Ordered <span class="font-mono">{line.qtyOrdered}</span> {line.uom}{#if line.unitsPerPack > 1} × <span class="font-mono">{line.unitsPerPack}</span>{/if}</div>
								{#if line.qtyReceived !== null}
									<div>
										Received <span class="font-mono">{line.qtyReceived}</span>
										{#if line.variance}
											<span class="ml-1 rounded bg-yellow-500/20 px-1.5 py-0.5 font-mono text-xs text-yellow-300">{line.variance > 0 ? '+' : ''}{line.variance}</span>
										{/if}
									</div>
								{/if}
							</div>
						</div>

						{#if isOpen && !line.lot}
							<div class="mt-3 grid gap-3 sm:grid-cols-2">
								<div class="flex items-end gap-2">
									<label class="block flex-1">
										<span class="mb-1 block text-xs font-semibold text-[var(--color-tron-text-secondary)]">{line.matched ? 'Change Part' : 'BIMS Part'}</span>
										<input class="tron-input min-h-[44px] w-full text-sm" list="rog-parts" bind:value={() => partPick[k] ?? '', (v) => (partPick[k] = v)} />
									</label>
									<TronButton class="min-h-[44px]" disabled={!partPick[k]} onclick={async () => {
										if (await post('linePart', { poId: po.id, lineNo: line.lineNo, partNumber: pickedPartNumber(partPick[k]) })) partPick[k] = '';
									}}>Match Part</TronButton>
								</div>
								<div class="flex items-end gap-2">
									<label class="block flex-1">
										<span class="mb-1 block text-xs font-semibold text-[var(--color-tron-text-secondary)]">Quantity Received ({line.uom})</span>
										<input
											class="tron-input min-h-[44px] w-full font-mono text-base"
											type="number" min="0" step="any" inputmode="decimal"
											bind:value={() => received[k] ?? String(line.qtyReceived ?? line.qtyOrdered), (v) => (received[k] = String(v ?? ''))}
										/>
									</label>
									<TronButton variant="primary" class="min-h-[44px]" onclick={() =>
										post('confirmLine', { poId: po.id, lineNo: line.lineNo, qtyReceived: received[k] ?? String(line.qtyReceived ?? line.qtyOrdered) })
									}>Confirm Quantity</TronButton>
								</div>
							</div>
							<div class="mt-3 flex flex-wrap items-end justify-between gap-3">
								{#if line.matched && line.status === 'confirmed'}
									<ScanBox class="w-full sm:w-80" label="Scan Lot Barcode" onScan={async (code) => { await post('scanLine', { poId: po.id, lineNo: line.lineNo, code }); }} />
								{:else}
									<span></span>
								{/if}
								<TronButton variant="ghost" class="min-h-[44px] text-xs" onclick={() => post('removeLine', { poId: po.id, lineNo: line.lineNo })}>Remove Line</TronButton>
							</div>
						{/if}

						{#if line.lot}
							<div class="mt-3 rounded bg-[var(--color-tron-cyan)]/10 p-3">
								<div class="flex flex-wrap items-center justify-between gap-2 text-sm">
									<a href="/parts/accession/{line.lot.id}" class="font-mono font-semibold text-[var(--color-tron-cyan)] hover:underline">
										{line.lot.lotNumber || 'Lot From An Earlier Session'}
									</a>
									{#if line.lot.inThisSession}
										<span class="font-mono text-xs text-[var(--color-tron-text-secondary)]">{line.lot.lotBarcode}</span>
										<span class="text-[var(--color-tron-text)]">Quantity <span class="font-mono">{line.lot.quantity}</span></span>
										<span class="text-[var(--color-tron-text)]">Bags Scanned <span class="font-mono">{line.lot.bags}</span></span>
									{/if}
								</div>
								{#if line.lot.inThisSession && !isOpen && line.lot.storageLocation}
									<div class="mt-1 text-sm text-[var(--color-tron-text)]">Location {line.lot.storageLocation}</div>
								{/if}
								{#if isOpen && line.lot.inThisSession}
									<div class="mt-3 grid gap-3 sm:grid-cols-2">
										<ScanBox label="Scan Next Bag" onScan={async (code) => { await post('scanLine', { poId: po.id, lineNo: line.lineNo, code }); }} />
										<div class="flex items-end gap-2">
											<label class="block flex-1">
												<span class="mb-1 block text-xs font-semibold text-[var(--color-tron-text-secondary)]">Storage Location</span>
												<input
													class="tron-input min-h-[44px] w-full text-sm" list="rog-locations"
													bind:value={() => locationPick[k] ?? line.lot.storageLocation, (v) => (locationPick[k] = v)}
												/>
											</label>
											<TronButton class="min-h-[44px]" disabled={!(locationPick[k] ?? line.lot.storageLocation)} onclick={() =>
												post('lotLocation', { lotId: line.lot.id, location: locationPick[k] ?? line.lot.storageLocation })
											}>Save Location</TronButton>
										</div>
									</div>
								{/if}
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

			{#if isOpen}
				<RogAddLineForm partsList="rog-parts" onAdd={(line) => post('addLine', { poId: po.id, ...line })} />
			{/if}
		</TronCard>
	{:else}
		<TronCard>
			<p class="text-sm text-[var(--color-tron-text-secondary)]">No purchase orders</p>
		</TronCard>
	{/each}

	{#if isOpen}
		<TronCard>
			<h2 class="mb-3 text-sm font-semibold text-[var(--color-tron-text)]">Add PO</h2>
			<form class="grid gap-3 sm:grid-cols-3" onsubmit={(e) => { e.preventDefault(); void addPo(); }}>
				<label class="block">
					<span class="mb-1 block text-xs font-semibold text-[var(--color-tron-text-secondary)]">PO Number</span>
					<input class="tron-input min-h-[44px] w-full font-mono text-base" bind:value={poNumber} autocomplete="off" />
				</label>
				<label class="block">
					<span class="mb-1 block text-xs font-semibold text-[var(--color-tron-text-secondary)]">Supplier</span>
					<input class="tron-input min-h-[44px] w-full text-base" list="rog-suppliers" bind:value={supplierName} autocomplete="off" />
				</label>
				<div class="flex items-end">
					<TronButton type="submit" variant="primary" class="min-h-[44px] w-full" disabled={!poNumber.trim() || !supplierName.trim()}>Add PO</TronButton>
				</div>
			</form>
		</TronCard>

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

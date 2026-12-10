<script lang="ts">
	import { TronCard } from '$lib/components/ui';

	let { data } = $props();
	const po = $derived(data.po);

	const kindLabel: Record<string, string> = { po: 'PO', packing_slip: 'Packing Slip', coc: 'COC', other: 'Other' };
	const statusLabel: Record<string, string> = {
		expected: 'Expected', confirmed: 'Confirmed', lot_issued: 'Lot Issued', rejected: 'Rejected',
		open: 'Open', received_partial: 'Received Partial', received_complete: 'Received Complete',
		in_progress: 'In Progress', accepted: 'Accepted', returned: 'Returned', other: 'Other'
	};
	const fieldLabel: Record<string, string> = {
		supplierPartNumber: 'Supplier P/N', buyerPartNumber: 'Brevitest P/N', description: 'Description',
		quantity: 'Quantity', unit: 'Unit', unitsPerPack: 'Units Per Pack'
	};
	const isImage = (name: string) => /\.(png|jpe?g|gif|webp|heic)$/i.test(name);
</script>

<svelte:head>
	<title>PO {po.poNumber}</title>
</svelte:head>

<div class="mx-auto max-w-5xl space-y-4 px-3 py-4 sm:px-4 sm:py-6">
	{#if data.test}
		<div class="rounded border-2 border-yellow-400 bg-yellow-400/10 px-4 py-3 text-sm font-semibold text-yellow-300">
			Test Mode · Nothing Here Reaches Inventory Or Real Lots
		</div>
	{/if}
	<div>
		<a href={data.base} class="text-sm text-[var(--color-tron-cyan)] hover:underline">&larr; {data.test ? 'Test Receiving Sessions' : 'Receiving Sessions'}</a>
		<h1 class="mt-1 font-mono text-xl font-bold text-[var(--color-tron-text)]">PO {po.poNumber}</h1>
		<p class="text-sm text-[var(--color-tron-text)]">{po.supplierName}</p>
		<p class="text-xs text-[var(--color-tron-text-secondary)]">
			{statusLabel[po.status] ?? po.status}
			{#if po.poBarcode} · PO Barcode <span class="font-mono">{po.poBarcode}</span>{/if}
		</p>
	</div>

	<TronCard>
		<h2 class="mb-3 text-sm font-semibold text-[var(--color-tron-text)]">Sessions</h2>
		<div class="flex flex-wrap gap-2">
			{#each po.sessions as s (s.id)}
				<a href="{data.base}/session/{s.id}" class="rounded border border-[var(--color-tron-border)] px-3 py-2 font-mono text-sm text-[var(--color-tron-cyan)] hover:underline">
					{s.sessionNumber}
				</a>
			{:else}
				<span class="text-sm text-[var(--color-tron-text-secondary)]">No sessions</span>
			{/each}
		</div>
	</TronCard>

	<TronCard>
		<h2 class="mb-3 text-sm font-semibold text-[var(--color-tron-text)]">Lines And Lots</h2>
		<div class="overflow-x-auto">
			<table class="w-full text-left text-sm">
				<thead class="text-xs text-[var(--color-tron-text-secondary)]">
					<tr>
						<th class="py-2 pr-3">Line</th>
						<th class="py-2 pr-3">Supplier P/N</th>
						<th class="py-2 pr-3">Part</th>
						<th class="py-2 pr-3">Ordered</th>
						<th class="py-2 pr-3">Received</th>
						<th class="py-2 pr-3">Variance</th>
						<th class="py-2 pr-3">Lot</th>
						<th class="py-2 pr-3">Status</th>
						<th class="py-2 pr-3">Critical Sign-Off</th>
					</tr>
				</thead>
				<tbody>
					{#each po.lines as line (line.lineNo)}
						<tr class="border-t border-[var(--color-tron-border)]/40 align-top">
							<td class="py-2 pr-3 font-mono text-[var(--color-tron-text)]">{line.lineNo}</td>
							<td class="py-2 pr-3 font-mono text-[var(--color-tron-text)]">{line.supplierPartNumber}</td>
							<td class="py-2 pr-3">
								{#if line.partId}
									<a href="/parts/{line.partId}" class="font-mono text-[var(--color-tron-cyan)] hover:underline">{line.partNumber}</a>
									<div class="text-xs text-[var(--color-tron-text-secondary)]">{line.partName}</div>
								{:else}
									<span class="text-yellow-300">No BIMS Part</span>
								{/if}
							</td>
							<td class="py-2 pr-3 font-mono text-[var(--color-tron-text)]">{line.qtyOrdered} {line.uom}</td>
							<td class="py-2 pr-3 font-mono text-[var(--color-tron-text)]">{line.qtyReceived ?? ''}</td>
							<td class="py-2 pr-3 font-mono {line.variance ? 'text-yellow-300' : 'text-[var(--color-tron-text)]'}">
								{line.variance === null ? '' : line.variance > 0 ? `+${line.variance}` : line.variance}
							</td>
							<td class="py-2 pr-3">
								{#if line.lot}
									{#if data.test}
										<span class="font-mono text-[var(--color-tron-cyan)]">{line.lot.lotNumber}</span>
									{:else}
										<a href="/parts/accession/{line.lot.id}" class="font-mono text-[var(--color-tron-cyan)] hover:underline">{line.lot.lotNumber}</a>
									{/if}
									<div class="font-mono text-xs text-[var(--color-tron-text-secondary)]">{line.lot.lotBarcode}</div>
								{/if}
							</td>
							<td class="py-2 pr-3 text-[var(--color-tron-text-secondary)]">{statusLabel[line.lot?.status || line.status] ?? line.status}</td>
							<td class="py-2 pr-3 text-xs">
								{#each line.signoffs as sig (sig.role)}
									<div class={sig.decision === 'approved' ? 'text-green-300' : 'font-semibold text-red-300'}>
										{sig.role} {sig.decision === 'approved' ? 'Approved' : 'Rejected'} · {sig.by}{#if sig.via === 'badge'} · Badge{/if} · {sig.at ? new Date(sig.at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : ''}{#if sig.reason} · {sig.reason}{/if}
									</div>
								{/each}
							</td>
						</tr>
					{:else}
						<tr><td colspan="9" class="py-2 text-[var(--color-tron-text-secondary)]">No lines</td></tr>
					{/each}
				</tbody>
			</table>
		</div>
	</TronCard>

	{#if po.reads.length}
		<TronCard>
			<h2 class="mb-3 text-sm font-semibold text-[var(--color-tron-text)]">Paperwork Reads</h2>
			<table class="w-full text-left text-sm">
				<thead class="text-xs text-[var(--color-tron-text-secondary)]">
					<tr><th class="py-2 pr-3">When</th><th class="py-2 pr-3">By</th><th class="py-2 pr-3">Duration (s)</th><th class="py-2 pr-3">Pages</th><th class="py-2 pr-3">Lines</th><th class="py-2 pr-3">Flagged</th><th class="py-2 pr-3">Best Guess</th><th class="py-2 pr-3">Turned (°)</th></tr>
				</thead>
				<tbody>
					{#each po.reads as r, i (i)}
						<tr class="border-t border-[var(--color-tron-border)]/40">
							<td class="py-2 pr-3 text-[var(--color-tron-text)]">{r.readAt ? new Date(r.readAt).toLocaleString() : ''}</td>
							<td class="py-2 pr-3 text-[var(--color-tron-text)]">{r.readBy}</td>
							<td class="py-2 pr-3 font-mono text-[var(--color-tron-text)]">{r.seconds}</td>
							<td class="py-2 pr-3 font-mono text-[var(--color-tron-text)]">{r.pages}</td>
							<td class="py-2 pr-3 font-mono text-[var(--color-tron-text)]">{r.lines}</td>
							<td class="py-2 pr-3 font-mono text-[var(--color-tron-text)]">{r.flagged}</td>
							<td class="py-2 pr-3 font-mono text-[var(--color-tron-text)]">{r.guessed}</td>
							<td class="py-2 pr-3 font-mono text-[var(--color-tron-text)]">{r.rotated}</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</TronCard>

		<TronCard>
			<h2 class="mb-3 text-sm font-semibold text-[var(--color-tron-text)]">Read Log</h2>
			{#each po.reads as r, i (i)}
				<div class="mb-4 last:mb-0">
					<div class="text-xs text-[var(--color-tron-text-secondary)]">{r.readAt ? new Date(r.readAt).toLocaleString() : ''} · {r.readBy}</div>
					{#if r.note}
						<p class="mt-1 text-sm text-[var(--color-tron-text)]"><span class="font-semibold">Document:</span> {r.note}</p>
					{/if}
					{#if r.issues.length}
						<div class="mt-2 overflow-x-auto">
							<table class="w-full text-left text-sm">
								<thead class="text-xs text-[var(--color-tron-text-secondary)]">
									<tr><th class="py-2 pr-3">Printed Line</th><th class="py-2 pr-3">PO Line</th><th class="py-2 pr-3">Fields</th><th class="py-2 pr-3">Reason</th><th class="py-2 pr-3">Outcome</th></tr>
								</thead>
								<tbody>
									{#each r.issues as issue, j (j)}
										<tr class="border-t border-[var(--color-tron-border)]/40 align-top">
											<td class="py-2 pr-3 font-mono text-[var(--color-tron-text)]">{issue.position ?? ''}</td>
											<td class="py-2 pr-3 font-mono text-[var(--color-tron-text)]">{issue.lineNo ?? ''}</td>
											<td class="py-2 pr-3 text-[var(--color-tron-text)]">{issue.fields.map((f: string) => fieldLabel[f] ?? f).join(', ')}</td>
											<td class="py-2 pr-3 text-[var(--color-tron-text)]">{issue.reason}</td>
											<td class="py-2 pr-3 {issue.outcome === 'Left Off The PO' ? 'font-semibold text-red-300' : 'text-[var(--color-tron-text-secondary)]'}">{issue.outcome}</td>
										</tr>
									{/each}
								</tbody>
							</table>
						</div>
					{:else if !r.note}
						<p class="mt-1 text-sm text-[var(--color-tron-text-secondary)]">Every line was read cleanly</p>
					{/if}
				</div>
			{/each}
		</TronCard>
	{/if}

	<TronCard>
		<h2 class="mb-3 text-sm font-semibold text-[var(--color-tron-text)]">Documents</h2>
		<div class="grid grid-cols-2 gap-3 sm:grid-cols-4">
			{#each po.documents as d (d.id)}
				<a href={d.fileUrl} target="_blank" rel="noopener" class="block rounded border border-[var(--color-tron-border)] p-2 hover:border-[var(--color-tron-cyan)]">
					{#if isImage(d.fileName)}
						<img src={d.fileUrl} alt={d.fileName} loading="lazy" class="mb-2 h-32 w-full rounded object-cover" />
					{/if}
					<div class="text-xs font-semibold text-[var(--color-tron-cyan)]">{kindLabel[d.kind]}{#if d.lineNo} · Line {d.lineNo}{/if}</div>
					<div class="truncate text-xs text-[var(--color-tron-text-secondary)]">{d.fileName}</div>
				</a>
			{:else}
				<span class="text-sm text-[var(--color-tron-text-secondary)]">No documents</span>
			{/each}
		</div>
	</TronCard>
</div>

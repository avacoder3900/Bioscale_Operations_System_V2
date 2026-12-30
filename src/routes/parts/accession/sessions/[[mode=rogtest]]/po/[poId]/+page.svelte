<script lang="ts">
	import { deserialize } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import ScanBox from '$lib/components/receiving/ScanBox.svelte';
	import { TronCard, TronButton } from '$lib/components/ui';

	let { data } = $props();
	const po = $derived(data.po);

	let message = $state('');
	let errorText = $state('');
	async function post(action: string, fields: Record<string, string | number>): Promise<boolean> {
		const body = new FormData();
		for (const [k, v] of Object.entries(fields)) body.append(k, String(v));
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
			errorText = result.type === 'failure' ? String((result.data as any)?.error ?? 'Not saved') : 'Not saved';
		} catch (err) {
			message = '';
			errorText = err instanceof Error ? err.message : 'Not saved';
		}
		return false;
	}

	// Corrections: a PO whose session is closed is changed only by a request
	// with a reason, approved by an admin who is not the person asking.
	type Draft = { reason: string } & Record<string, string>;
	let poDraft = $state<Draft | null>(null);
	let lineDraft = $state<Record<number, Draft | undefined>>({});
	const pickedPartNumber = (value: string) => value.trim().split(/\s+/)[0] ?? '';
	function openLineDraft(line: any) {
		lineDraft[line.lineNo] = {
			reason: '', partPick: line.partId ? `${line.partNumber}  ${line.partName}` : '',
			supplierPartNumber: line.supplierPartNumber, description: line.description,
			qtyOrdered: String(line.qtyOrdered), uom: line.uom, unitsPerPack: String(line.unitsPerPack),
			qtyReceived: line.qtyReceived === null ? '' : String(line.qtyReceived)
		};
	}
	async function sendLineDraft(lineNo: number) {
		const d = lineDraft[lineNo];
		if (!d) return;
		const { partPick, ...fields } = d;
		if (await post('requestCorrection', { lineNo, partNumber: pickedPartNumber(partPick), ...fields })) lineDraft[lineNo] = undefined;
	}
	const pending = (lineNo: number | null) => po.corrections.some((c: any) => c.status === 'pending' && c.lineNo === lineNo);

	let badge = $state<Record<string, string>>({});
	let rejectReason = $state<Record<string, string | undefined>>({});
	// This login may approve when it is an admin and did not ask for the change
	// (a test is one person, so there an admin may approve their own).
	const needsBadge = (c: any) => !(data.isAdmin && (data.test || c.requestedBy !== data.username));
	const decide = (c: any, decision: 'approve' | 'reject') =>
		post('decideCorrection', { correctionId: c.id, decision, reason: rejectReason[c.id] ?? '', badge: badge[c.id] ?? '' });
	const correctionLabel: Record<string, string> = {
		poNumber: 'PO Number', supplierName: 'Supplier', supplierPartNumber: 'Supplier P/N', description: 'Description',
		uom: 'Unit', qtyOrdered: 'Quantity Ordered', unitsPerPack: 'Units Per Pack', qtyReceived: 'Quantity Received', partNumber: 'BIMS Part'
	};
	const when = (d: string | null) => (d ? new Date(d).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '');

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

	{#if message || errorText}
		<div class="sticky top-2 z-10 rounded border px-4 py-3 text-sm {errorText ? 'border-red-500/40 bg-red-950 text-red-300' : 'border-green-500/40 bg-green-950 text-green-300'}" role="status">
			{errorText || message}
		</div>
	{/if}

	{#if data.cleared}
		<datalist id="po-parts">
			{#each data.parts as p (p.partNumber)}
				<option value="{p.partNumber}  {p.name}"></option>
			{/each}
		</datalist>
		<TronCard>
			<div class="flex flex-wrap items-center justify-between gap-3">
				<h2 class="text-sm font-semibold text-[var(--color-tron-text)]">Locked · Session Closed</h2>
				{#if !poDraft && !pending(null)}
					<TronButton size="sm" class="!border !border-[var(--color-tron-cyan)]/70 !px-3 !py-1.5" onclick={() => (poDraft = { reason: '', poNumber: po.poNumber, supplierName: po.supplierName })}>Correct PO Number Or Supplier</TronButton>
				{/if}
			</div>
			{#if poDraft}
				{@const pd = poDraft}
				<form class="mt-3 grid gap-3 sm:grid-cols-2" onsubmit={async (e) => { e.preventDefault(); if (await post('requestCorrection', pd)) poDraft = null; }}>
					<label class="block">
						<span class="mb-1 block text-xs font-semibold text-[var(--color-tron-text-secondary)]">PO Number</span>
						<input class="tron-input min-h-[44px] w-full font-mono text-sm" bind:value={pd.poNumber} autocomplete="off" />
					</label>
					<label class="block">
						<span class="mb-1 block text-xs font-semibold text-[var(--color-tron-text-secondary)]">Supplier</span>
						<input class="tron-input min-h-[44px] w-full text-sm" bind:value={pd.supplierName} autocomplete="off" />
					</label>
					<label class="block sm:col-span-2">
						<span class="mb-1 block text-xs font-semibold text-[var(--color-tron-text-secondary)]">Reason For Correction</span>
						<input class="tron-input min-h-[44px] w-full text-sm" bind:value={pd.reason} autocomplete="off" />
					</label>
					<div class="flex gap-2 sm:col-span-2">
						<TronButton type="submit" variant="primary" class="min-h-[44px]" disabled={!pd.reason.trim()}>Send For Admin Approval</TronButton>
						<TronButton class="min-h-[44px]" onclick={() => (poDraft = null)}>Cancel</TronButton>
					</div>
				</form>
			{/if}
		</TronCard>
	{/if}

	{#if po.corrections.length}
		<TronCard>
			<h2 class="mb-3 text-sm font-semibold text-[var(--color-tron-text)]">Corrections</h2>
			<div class="space-y-3">
				{#each po.corrections as c (c.id)}
					<div class="rounded border p-3 {c.status === 'pending' ? 'border-yellow-400 bg-yellow-400/5' : 'border-[var(--color-tron-border)]'}">
						<div class="flex flex-wrap items-center justify-between gap-2 text-sm">
							<span class="font-semibold text-[var(--color-tron-text)]">{c.target === 'po' ? 'PO' : `Line ${c.lineNo}`}</span>
							<span class="rounded px-2 py-1 text-xs font-bold {c.status === 'pending' ? 'bg-yellow-400 text-black' : c.status === 'approved' ? 'bg-green-500/20 text-green-300' : 'bg-red-500/20 text-red-300'}">
								{c.status === 'pending' ? '⚠ Awaiting Admin Approval' : c.status === 'approved' ? 'Approved And Applied' : 'Rejected'}
							</span>
						</div>
						<ul class="mt-2 space-y-1 text-sm text-[var(--color-tron-text)]">
							{#each c.changes as ch (ch.field)}
								<li>{correctionLabel[ch.field] ?? ch.field}: <span class="font-mono text-[var(--color-tron-text-secondary)] line-through">{ch.from}</span> &rarr; <span class="font-mono font-semibold">{ch.to}</span></li>
							{/each}
						</ul>
						<div class="mt-2 text-xs text-[var(--color-tron-text-secondary)]">Asked By {c.requestedBy} · {when(c.requestedAt)} · {c.reason}</div>
						{#if c.decidedBy}
							<div class="text-xs text-[var(--color-tron-text-secondary)]">{c.status === 'approved' ? 'Approved' : 'Rejected'} By {c.decidedBy}{#if c.decidedVia === 'badge'} · Badge{/if} · {when(c.decidedAt)}{#if c.decisionReason} · {c.decisionReason}{/if}</div>
						{/if}
						{#if c.status === 'pending' && data.cleared}
							{#if needsBadge(c)}
								<div class="mt-3">
									<ScanBox class="w-full sm:w-80" label="Scan Admin Badge" onScan={async (code) => { badge[c.id] = code; }} />
									{#if badge[c.id]}<div class="mt-1 text-sm text-green-300">Badge Scanned</div>{/if}
								</div>
							{/if}
							{#if rejectReason[c.id] !== undefined}
								<label class="mt-3 block">
									<span class="mb-1 block text-xs font-semibold text-[var(--color-tron-text-secondary)]">Reason For Rejecting</span>
									<input class="tron-input min-h-[44px] w-full text-sm" bind:value={() => rejectReason[c.id] ?? '', (v) => (rejectReason[c.id] = v)} autocomplete="off" />
								</label>
								<div class="mt-3 flex flex-wrap gap-2">
									<TronButton variant="danger" class="min-h-[44px]" disabled={!rejectReason[c.id]?.trim() || (needsBadge(c) && !badge[c.id])} onclick={() => decide(c, 'reject')}>Confirm Reject</TronButton>
									<TronButton class="min-h-[44px]" onclick={() => (rejectReason[c.id] = undefined)}>Back</TronButton>
								</div>
							{:else}
								<div class="mt-3 flex flex-wrap gap-2">
									<TronButton variant="primary" class="min-h-[44px] px-6" disabled={needsBadge(c) && !badge[c.id]} onclick={() => decide(c, 'approve')}>Approve</TronButton>
									<TronButton variant="danger" class="min-h-[44px]" onclick={() => (rejectReason[c.id] = '')}>Reject</TronButton>
								</div>
							{/if}
						{/if}
					</div>
				{/each}
			</div>
		</TronCard>
	{/if}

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
						{#if data.cleared}<th class="py-2 pr-3"></th>{/if}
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
							{#if data.cleared}
								<td class="py-2 pr-3">
									{#if pending(line.lineNo)}
										<span class="rounded bg-yellow-400 px-2 py-1 text-xs font-bold text-black">⚠ Correction Waiting</span>
									{:else if !lineDraft[line.lineNo]}
										<TronButton size="sm" class="!border !border-[var(--color-tron-cyan)]/70 !px-3 !py-1.5" onclick={() => openLineDraft(line)}>Correct Line</TronButton>
									{/if}
								</td>
							{/if}
						</tr>
						{#if lineDraft[line.lineNo] && data.cleared}
							{@const ld = lineDraft[line.lineNo]!}
							<tr>
								<td colspan="10" class="pb-4">
									<form class="grid grid-cols-2 gap-3 rounded border border-[var(--color-tron-cyan)]/40 p-3 sm:grid-cols-6" onsubmit={(e) => { e.preventDefault(); void sendLineDraft(line.lineNo); }}>
										<label class="col-span-2 block sm:col-span-6">
											<span class="mb-1 block text-xs font-semibold text-[var(--color-tron-text-secondary)]">BIMS Part</span>
											<input class="tron-input min-h-[44px] w-full text-sm" list="po-parts" bind:value={ld.partPick} autocomplete="off" />
										</label>
										<label class="col-span-2 block">
											<span class="mb-1 block text-xs font-semibold text-[var(--color-tron-text-secondary)]">Supplier P/N</span>
											<input class="tron-input min-h-[44px] w-full font-mono text-sm" bind:value={ld.supplierPartNumber} autocomplete="off" />
										</label>
										<label class="col-span-2 block sm:col-span-4">
											<span class="mb-1 block text-xs font-semibold text-[var(--color-tron-text-secondary)]">Description</span>
											<input class="tron-input min-h-[44px] w-full text-sm" bind:value={ld.description} autocomplete="off" />
										</label>
										<label class="block">
											<span class="mb-1 block text-xs font-semibold text-[var(--color-tron-text-secondary)]">Quantity Ordered</span>
											<input class="tron-input min-h-[44px] w-full font-mono text-sm" type="number" min="0" step="any" inputmode="decimal" bind:value={ld.qtyOrdered} />
										</label>
										<label class="block">
											<span class="mb-1 block text-xs font-semibold text-[var(--color-tron-text-secondary)]">Unit</span>
											<input class="tron-input min-h-[44px] w-full text-sm" bind:value={ld.uom} autocomplete="off" />
										</label>
										<label class="block">
											<span class="mb-1 block text-xs font-semibold text-[var(--color-tron-text-secondary)]">Units Per Pack</span>
											<input class="tron-input min-h-[44px] w-full font-mono text-sm" type="number" min="1" step="any" inputmode="decimal" bind:value={ld.unitsPerPack} />
										</label>
										{#if line.qtyReceived !== null}
											<label class="block">
												<span class="mb-1 block text-xs font-semibold text-[var(--color-tron-text-secondary)]">Quantity Received</span>
												<input class="tron-input min-h-[44px] w-full font-mono text-sm" type="number" min="0" step="any" inputmode="decimal" bind:value={ld.qtyReceived} />
											</label>
										{/if}
										<label class="col-span-2 block sm:col-span-6">
											<span class="mb-1 block text-xs font-semibold text-[var(--color-tron-text-secondary)]">Reason For Correction</span>
											<input class="tron-input min-h-[44px] w-full text-sm" bind:value={ld.reason} autocomplete="off" />
										</label>
										<div class="col-span-2 flex gap-2 sm:col-span-6">
											<TronButton type="submit" variant="primary" class="min-h-[44px]" disabled={!ld.reason.trim()}>Send For Admin Approval</TronButton>
											<TronButton class="min-h-[44px]" onclick={() => (lineDraft[line.lineNo] = undefined)}>Cancel</TronButton>
										</div>
									</form>
								</td>
							</tr>
						{/if}
					{:else}
						<tr><td colspan="10" class="py-2 text-[var(--color-tron-text-secondary)]">No lines</td></tr>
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

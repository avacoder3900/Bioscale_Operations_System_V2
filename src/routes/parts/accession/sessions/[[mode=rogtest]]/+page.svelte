<script lang="ts">
	import { enhance } from '$app/forms';
	import { goto } from '$app/navigation';
	import ScanBox from '$lib/components/receiving/ScanBox.svelte';
	import { TronCard, TronButton } from '$lib/components/ui';

	let { data, form } = $props();

	let starting = $state(false);
	let scanError = $state('');
	let confirmWipe = $state(false);

	async function openScanned(code: string) {
		scanError = '';
		const res = await fetch(`/api/rog/resolve?code=${encodeURIComponent(code)}${data.test ? '&test=1' : ''}`);
		const body = await res.json().catch(() => ({}));
		if (res.ok && body.href) await goto(body.href);
		else scanError = body.error ?? `Nothing in BIMS has barcode "${code}"`;
	}

	function when(d: string | null): string {
		return d ? new Date(d).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';
	}
</script>

<svelte:head>
	<title>{data.test ? 'Test Receiving Sessions' : 'Receiving Sessions'}</title>
</svelte:head>

<div class="mx-auto max-w-4xl space-y-4 px-4 py-6">
	<a href="/parts/accession" class="text-sm text-[var(--color-tron-cyan)] hover:underline">&larr; ROG</a>

	{#if data.test}
		<div class="rounded border-2 border-yellow-400 bg-yellow-400/10 px-4 py-3 text-sm font-semibold text-yellow-300">
			Test Mode · Nothing Here Reaches Inventory Or Real Lots
		</div>
	{/if}

	<div class="flex flex-wrap items-center justify-between gap-3">
		<h1 class="text-lg font-bold text-[var(--color-tron-text)]">{data.test ? 'Test Receiving Sessions' : 'Receiving Sessions'}</h1>
		<div class="flex flex-wrap items-center gap-3">
			{#if data.liveEnabled}
				<a href={data.test ? '/parts/accession/sessions' : '/parts/accession/sessions/test'} class="tron-button flex min-h-[48px] items-center px-4 text-sm">
					{data.test ? 'Leave Test Mode' : 'Test Mode'}
				</a>
			{/if}
			<form method="POST" action="?/start" use:enhance={() => {
				starting = true;
				return async ({ update }) => {
					starting = false;
					await update();
				};
			}}>
				<TronButton type="submit" variant="primary" class="min-h-[48px] px-6 text-base" disabled={starting}>
					{data.test ? 'Start Test Session' : 'Start Session'}
				</TronButton>
			</form>
		</div>
	</div>

	{#if form?.error}
		<div class="rounded border border-red-500/40 bg-red-900/30 px-4 py-3 text-sm text-red-300">{form.error}</div>
	{/if}
	{#if form?.message}
		<div class="rounded border border-green-500/40 bg-green-900/30 px-4 py-3 text-sm text-green-300">{form.message}</div>
	{/if}

	<TronCard>
		<ScanBox label="Scan Any Barcode" onScan={openScanned} autofocus />
		{#if scanError}
			<p class="mt-2 text-sm text-red-300">{scanError}</p>
		{/if}
	</TronCard>

	{#if data.awaiting.length}
		<TronCard>
			<h2 class="mb-3 text-sm font-semibold text-yellow-300">⚠ Awaiting Manager Sign-Off · {data.awaiting.length}</h2>
			{#each data.awaiting as w (w.href)}
				<a
					href={w.href}
					class="mb-2 flex min-h-[56px] flex-wrap items-center justify-between gap-2 rounded border border-yellow-400/60 bg-yellow-400/10 px-4 py-3 last:mb-0 hover:bg-yellow-400/20"
				>
					<span>
						<span class="font-mono text-base text-[var(--color-tron-cyan)]">{w.partNumber}</span>
						<span class="ml-2 text-sm text-[var(--color-tron-text)]">{w.partName}</span>
					</span>
					<span class="text-sm text-[var(--color-tron-text)]">Received <span class="font-mono">{w.qtyReceived}</span> {w.uom}</span>
					<span class="text-xs text-[var(--color-tron-text-secondary)]">
						{w.sessionNumber} · PO {w.poNumber} Line {w.lineNo} · {w.supplierName} · Operator {w.operator} · {when(w.signedAt)}
					</span>
				</a>
			{/each}
		</TronCard>
	{/if}

	{#if data.corrections.length}
		<TronCard>
			<h2 class="mb-3 text-sm font-semibold text-yellow-300">⚠ Corrections Awaiting Admin Approval · {data.corrections.length}</h2>
			{#each data.corrections as c (c.id)}
				<a
					href={c.href}
					class="mb-2 flex min-h-[56px] flex-wrap items-center justify-between gap-2 rounded border border-yellow-400/60 bg-yellow-400/10 px-4 py-3 last:mb-0 hover:bg-yellow-400/20"
				>
					<span class="font-mono text-base text-[var(--color-tron-cyan)]">PO {c.poNumber} · {c.what}</span>
					<span class="text-sm text-[var(--color-tron-text)]">{c.reason}</span>
					<span class="text-xs text-[var(--color-tron-text-secondary)]">{c.supplierName} · {c.fields} {c.fields === 1 ? 'Change' : 'Changes'} · Asked By {c.requestedBy} · {when(c.requestedAt)}</span>
				</a>
			{/each}
		</TronCard>
	{/if}

	<TronCard>
		<h2 class="mb-3 text-sm font-semibold text-[var(--color-tron-text)]">Open Sessions</h2>
		{#each data.open as s (s.id)}
			<a
				href="{data.base}/session/{s.id}"
				class="mb-2 flex min-h-[56px] flex-wrap items-center justify-between gap-2 rounded border border-[var(--color-tron-cyan)]/40 bg-[var(--color-tron-cyan)]/10 px-4 py-3 last:mb-0 hover:bg-[var(--color-tron-cyan)]/20"
			>
				<span class="font-mono text-base text-[var(--color-tron-cyan)]">{s.sessionNumber}</span>
				<span class="text-sm text-[var(--color-tron-text)]">{s.suppliers.join(', ')}</span>
				<span class="text-xs text-[var(--color-tron-text-secondary)]">
					{s.poCount} POs · {s.lotCount} Lots · {s.openedBy} · {when(s.openedAt)}
				</span>
			</a>
		{:else}
			<p class="text-sm text-[var(--color-tron-text-secondary)]">No open sessions</p>
		{/each}
	</TronCard>

	<TronCard>
		<h2 class="mb-3 text-sm font-semibold text-[var(--color-tron-text)]">Closed Sessions</h2>
		{#if data.closed.length}
			<div class="overflow-x-auto">
				<table class="w-full text-left text-sm">
					<thead class="text-xs text-[var(--color-tron-text-secondary)]">
						<tr>
							<th class="py-2 pr-3">Session</th>
							<th class="py-2 pr-3">Suppliers</th>
							<th class="py-2 pr-3">POs</th>
							<th class="py-2 pr-3">Lots</th>
							<th class="py-2 pr-3">Closed</th>
						</tr>
					</thead>
					<tbody>
						{#each data.closed as s (s.id)}
							<tr class="border-t border-[var(--color-tron-border)]/40">
								<td class="py-2 pr-3">
									<a href="{data.base}/session/{s.id}" class="font-mono text-[var(--color-tron-cyan)] hover:underline">{s.sessionNumber}</a>
								</td>
								<td class="py-2 pr-3 text-[var(--color-tron-text)]">{s.suppliers.join(', ')}</td>
								<td class="py-2 pr-3 font-mono text-[var(--color-tron-text)]">{s.poCount}</td>
								<td class="py-2 pr-3 font-mono text-[var(--color-tron-text)]">{s.lotCount}</td>
								<td class="py-2 pr-3 text-[var(--color-tron-text-secondary)]">{when(s.closedAt)}</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		{:else}
			<p class="text-sm text-[var(--color-tron-text-secondary)]">No closed sessions</p>
		{/if}
	</TronCard>

	{#if data.test}
		<TronCard>
			<h2 class="mb-3 text-sm font-semibold text-[var(--color-tron-text)]">Delete All Test Data</h2>
			{#if confirmWipe}
				<form method="POST" action="?/wipe" class="flex flex-wrap gap-3" use:enhance={() => async ({ update }) => {
					confirmWipe = false;
					await update();
				}}>
					<TronButton type="submit" variant="danger" class="min-h-[44px]">Yes, Delete All Test Data</TronButton>
					<TronButton class="min-h-[44px]" onclick={() => (confirmWipe = false)}>Cancel</TronButton>
				</form>
			{:else}
				<TronButton variant="danger" class="min-h-[44px]" onclick={() => (confirmWipe = true)}>Delete All Test Data</TronButton>
			{/if}
		</TronCard>
	{/if}
</div>

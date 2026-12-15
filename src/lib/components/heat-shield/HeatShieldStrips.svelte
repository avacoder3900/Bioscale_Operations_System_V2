<script lang="ts">
	import { enhance } from '$app/forms';
	import { newTabLinks } from '$lib/actions/new-tab-links';
	import type { HeatShieldPageData } from '$lib/heat-shield/types';

	let { data, form }: { data: HeatShieldPageData; form: { success?: boolean; message?: string; error?: string } | null } = $props();

	let cutting = $state(false);
	let lightbox = $state<{ url: string; caption: string } | null>(null);

	const fmt = (d: string | null) => (d ? new Date(d).toLocaleString() : '—');
	const short = $derived(data.components.filter((c) => c.inventoryCount < c.perCut));
</script>

<div class="mx-auto max-w-6xl space-y-6 p-4">
	<h1 class="text-2xl font-bold text-[var(--color-tron-text)]">Heat Shield Strips</h1>

	{#if !data.strip}
		<p class="rounded border border-red-500/40 bg-red-900/20 px-4 py-3 text-red-300">{data.stripPartNumber} is not in BIMS.</p>
	{:else}
		<div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
			<div class="rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] px-5 py-4">
				<div class="text-sm text-[var(--color-tron-text-secondary)]">Strips On Hand</div>
				<div class="mt-1 font-mono text-3xl text-[var(--color-tron-cyan)]">{data.strip.inventoryCount}</div>
				{#if data.strip.id}
					<a href="/parts/{data.strip.id}" class="mt-1 block text-sm text-[var(--color-tron-text-secondary)] hover:text-[var(--color-tron-cyan)]">{data.strip.partNumber} {data.strip.name}</a>
				{:else}
					<div class="mt-1 text-sm text-[var(--color-tron-text-secondary)]">{data.strip.partNumber} {data.strip.name}</div>
				{/if}
			</div>
			{#each data.components as c (c.id)}
				<div class="rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] px-5 py-4">
					<div class="text-sm text-[var(--color-tron-text-secondary)]">Tape On Hand</div>
					<div class="mt-1 font-mono text-3xl {c.inventoryCount < c.perCut ? 'text-red-300' : 'text-[var(--color-tron-text)]'}">{c.inventoryCount} <span class="text-base">{c.unit}</span></div>
					<a href="/parts/{c.id}" class="mt-1 block text-sm text-[var(--color-tron-text-secondary)] hover:text-[var(--color-tron-cyan)]">{c.partNumber} {c.name} · {c.perCut} {c.unit} Per Cut</a>
				</div>
			{/each}
			<div class="flex flex-col justify-center gap-2 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] px-5 py-4">
				<form
					method="POST"
					action="?/cut"
					use:enhance={() => {
						cutting = true;
						return async ({ update }) => {
							await update();
							cutting = false;
						};
					}}
				>
					<button
						type="submit"
						disabled={cutting || short.length > 0}
						class="w-full rounded bg-[var(--color-tron-cyan)] px-4 py-3 text-lg font-semibold text-black disabled:cursor-not-allowed disabled:opacity-50"
					>
						{cutting ? 'Cutting…' : `Cut ${data.stripsPerCut} Strips`}
					</button>
				</form>
				{#if short.length}
					<p class="text-sm text-red-300">Not enough {short.map((c) => c.partNumber).join(', ')}.</p>
				{/if}
			</div>
		</div>

		{#if form?.success}
			<p class="rounded border border-green-500/40 bg-green-900/20 px-4 py-3 text-green-300">{form.message}</p>
		{/if}
		{#if form?.error}
			<p class="rounded border border-red-500/40 bg-red-900/20 px-4 py-3 text-red-300">{form.error}</p>
		{/if}
	{/if}

	{#if data.procedure}
		<section class="space-y-3">
			<h2 class="text-xl font-semibold text-[var(--color-tron-text)]">Cricut Directions For Cutting</h2>
			{#each data.procedure.steps as step (step._id)}
				<article class="rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] px-5 py-4">
					<h3 class="font-semibold text-[var(--color-tron-text)]">Step {step.stepNumber}. {step.title}</h3>
					{#if step.instructionsHtml}
						<div class="wi-prose mt-2 text-sm text-[var(--color-tron-text)]" use:newTabLinks>{@html step.instructionsHtml}</div>
					{/if}
					{#if step.images?.length}
						<div class="mt-3 flex flex-wrap gap-3">
							{#each step.images as im, i (im._id)}
								<figure class="max-w-full">
									<button type="button" onclick={() => (lightbox = { url: im.url, caption: im.caption || `Step ${step.stepNumber} Photo ${i + 1}` })} class="block overflow-hidden rounded border border-[var(--color-tron-border)] bg-white hover:border-[var(--color-tron-cyan)]/60">
										<img src={im.url} alt={im.alt || im.caption || `Step ${step.stepNumber} Photo ${i + 1}`} loading="lazy" class="max-h-80 max-w-full object-contain" />
									</button>
									{#if im.caption}<figcaption class="mt-1 text-sm font-bold text-[var(--color-tron-text)]">{im.caption}</figcaption>{/if}
								</figure>
							{/each}
						</div>
					{/if}
				</article>
			{/each}
		</section>
	{/if}

	{#if data.strip}
		<section>
			<h2 class="mb-2 text-xl font-semibold text-[var(--color-tron-text)]">Recent Cuts</h2>
			{#if data.cuts.length === 0}
				<p class="text-sm text-[var(--color-tron-text-secondary)]">No Cuts Yet</p>
			{:else}
				<table class="w-full text-sm">
					<thead>
						<tr class="text-left text-[var(--color-tron-text-secondary)]">
							<th class="py-1 pr-4">When</th>
							<th class="py-1 pr-4">Strips</th>
							<th class="py-1 pr-4">Stock</th>
							<th class="py-1">By</th>
						</tr>
					</thead>
					<tbody>
						{#each data.cuts as c (c.id)}
							<tr class="border-t border-[var(--color-tron-border)] text-[var(--color-tron-text)]">
								<td class="py-1 pr-4">{fmt(c.at)}</td>
								<td class="py-1 pr-4 font-mono">+{c.quantity}</td>
								<td class="py-1 pr-4 font-mono">{c.previousQuantity} → {c.newQuantity}</td>
								<td class="py-1">{c.by ?? '—'}</td>
							</tr>
						{/each}
					</tbody>
				</table>
			{/if}
		</section>
	{/if}
</div>

{#if lightbox}
	<button type="button" class="fixed inset-0 z-50 flex flex-col items-center justify-center bg-black/80 p-6" onclick={() => (lightbox = null)}>
		<img src={lightbox.url} alt={lightbox.caption} class="max-h-[85vh] max-w-full bg-white object-contain" />
		<span class="mt-2 text-white">{lightbox.caption}</span>
	</button>
{/if}

<style>
	.wi-prose :global(p) { margin: 0 0 0.5rem; }
	.wi-prose :global(a) { color: var(--color-tron-cyan); text-decoration: underline; }
	.wi-prose :global(p:last-child) { margin-bottom: 0; }
	.wi-prose :global(ul), .wi-prose :global(ol) { margin: 0.25rem 0 0.5rem 1.25rem; }
	.wi-prose :global(ul) { list-style: disc; }
	.wi-prose :global(ol) { list-style: decimal; }
</style>

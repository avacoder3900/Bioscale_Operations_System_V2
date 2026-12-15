<script lang="ts">
	import { newTabLinks } from '$lib/actions/new-tab-links';
	import type { HeatShieldPageData } from '$lib/heat-shield/types';

	let { data }: { data: HeatShieldPageData } = $props();

	let lightbox = $state<{ url: string; caption: string } | null>(null);
</script>

<div class="mx-auto max-w-6xl space-y-6 p-4">
	<h1 class="text-2xl font-bold text-[var(--color-tron-text)]">Heat Shield Strips</h1>

	{#if data.tape}
		<div class="inline-block rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] px-5 py-4">
			<div class="text-sm text-[var(--color-tron-text-secondary)]">Tape On Hand</div>
			<div class="mt-1 font-mono text-3xl {data.tape.inventoryCount < data.perSpu ? 'text-red-300' : 'text-[var(--color-tron-text)]'}">{data.tape.inventoryCount} <span class="text-base">{data.tape.unit}</span></div>
			<a href="/parts/{data.tape.id}" class="mt-1 block text-sm text-[var(--color-tron-text-secondary)] hover:text-[var(--color-tron-cyan)]">{data.tape.partNumber} {data.tape.name} · {data.perSpu} {data.tape.unit} Per SPU</a>
		</div>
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

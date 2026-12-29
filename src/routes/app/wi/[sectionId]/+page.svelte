<script lang="ts">
	import { page } from '$app/stores';

	let { data }: { data: any } = $props();

	const steps = $derived(data.section.steps as any[]);
	// The position lives in the URL (?step=) so a reload or a shared link opens the same step.
	const index = $derived.by(() => {
		const n = Number($page.url.searchParams.get('step'));
		return Number.isInteger(n) && n >= 1 && n <= steps.length ? n - 1 : 0;
	});
	const step = $derived(steps[index]);
</script>

<div class="flex flex-col gap-3">
	<a class="app-muted" href="/app/wi">‹ All Sections</a>

	<div>
		<h2 class="font-bold">{data.section.label}</h2>
		{#if data.section.title}<p class="app-muted">{data.section.title}</p>{/if}
	</div>

	{#if !step}
		<p class="app-muted">This section has no steps.</p>
	{:else}
		{#if index === 0 && data.section.notesHtml}
			<div class="wi-prose notes">{@html data.section.notesHtml}</div>
		{/if}

		<div class="flex items-baseline justify-between">
			<h3 class="text-lg font-bold">Step {step.stepNumber}{step.title ? ` · ${step.title}` : ''}</h3>
			<span class="app-muted shrink-0">{index + 1} / {steps.length}</span>
		</div>

		{#if step.requiresEsd}
			<p class="app-msg error">⚠ ESD Protection Required</p>
		{/if}

		<div class="wi-prose">{@html step.instructionsHtml}</div>

		{#each step.images as im (im.id)}
			<figure>
				<img src={im.url} alt={im.alt || `Step ${step.stepNumber}`} loading="lazy" class="w-full rounded" />
				{#if im.caption}<figcaption class="app-muted mt-1">{im.caption}</figcaption>{/if}
			</figure>
		{/each}

		{#if step.materials.length}
			<section class="flex flex-col gap-2">
				<h4 class="font-bold">Materials</h4>
				<ul class="flex flex-col gap-2">
					{#each step.materials as m (m.id)}
						<li class="app-row">
							<span class="min-w-0">
								<span class="block truncate font-semibold">{m.name}</span>
								<span class="app-muted block truncate">{m.partNumber ?? m.kind} · {m.quantity} {m.unit}</span>
							</span>
							{#if m.onHand !== null}
								<span class="shrink-0 text-right">
									<span class="block font-bold tabular-nums" class:low={m.onHand < m.quantity}>{m.onHand}</span>
									<span class="app-muted block">On Hand</span>
								</span>
							{/if}
						</li>
					{/each}
				</ul>
			</section>
		{/if}
	{/if}
</div>

{#if steps.length > 1}
	<div class="step-nav">
		{#if index > 0}
			<a class="app-btn" href="?step={index}" data-sveltekit-replacestate>Back</a>
		{:else}
			<span></span>
		{/if}
		{#if index < steps.length - 1}
			<a class="app-btn app-btn-primary" href="?step={index + 2}" data-sveltekit-replacestate>Next</a>
		{:else}
			<a class="app-btn app-btn-primary" href="/app/wi">Finish Section</a>
		{/if}
	</div>
{/if}

<style>
	.step-nav {
		position: sticky;
		bottom: calc(env(safe-area-inset-bottom) + 4.25rem);
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 0.5rem;
		margin-top: 1rem;
		padding: 0.5rem 0;
		background: var(--color-tron-bg-primary);
	}
	.low {
		color: var(--color-tron-red);
	}
	.notes {
		padding: 0.6rem 0.8rem;
		border: 1px solid var(--color-tron-yellow);
		border-radius: 0.6rem;
	}
	.wi-prose :global(p) { margin: 0 0 0.5rem; }
	.wi-prose :global(p:last-child) { margin-bottom: 0; }
	.wi-prose :global(a) { color: var(--color-tron-cyan); text-decoration: underline; }
	.wi-prose :global(ul), .wi-prose :global(ol) { margin: 0.25rem 0 0.5rem 1.25rem; }
	.wi-prose :global(ul) { list-style: disc; }
	.wi-prose :global(ol) { list-style: decimal; }
	.wi-prose :global(img) { max-width: 100%; height: auto; }
	.wi-prose :global(table) { display: block; max-width: 100%; overflow-x: auto; }
</style>

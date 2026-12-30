<script lang="ts">
	// Shell for every /list page: one phone-width column with the list tab bar on top.
	// While another /list page loads, three grey placeholder rows stand in for it (PRD 04 §8.1).
	import { navigating } from '$app/stores';
	import ListTabs from '$lib/components/list/ListTabs.svelte';

	let { children } = $props();
	const loading = $derived(
		!!$navigating?.to &&
			$navigating.to.url.pathname.startsWith('/list') &&
			$navigating.to.url.pathname !== $navigating.from?.url.pathname
	);
</script>

<div class="mx-auto w-full max-w-[720px] space-y-4 text-base">
	<ListTabs />
	{#if loading}
		<div class="space-y-2" role="status" aria-label="Loading" data-list-loading>
			{#each [0, 1, 2] as i (i)}
				<div class="h-20 animate-pulse rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-tertiary)] opacity-60"></div>
			{/each}
		</div>
	{:else}
		{@render children()}
	{/if}
</div>

<script lang="ts">
	// A /list page that failed to load: the server's message in a red banner, and Retry (PRD 04 §8.1).
	import { page } from '$app/stores';
	import { btn } from '$lib/components/list/list-client';

	const notFound = $derived($page.status === 404);
	const message = $derived(
		$page.error?.message && $page.error.message !== 'Internal Error' ? $page.error.message : 'Something went wrong. Try again.'
	);
</script>

<div
	class="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-[var(--color-tron-bg-secondary)] px-4 py-3 text-sm"
	style="border-color: var(--color-tron-red); color: var(--color-tron-red);"
	role="alert"
	data-list-error
>
	<span class="min-w-0 break-words">{message}</span>
	{#if notFound}
		<a class={btn} href="/list">My List</a>
	{:else}
		<button type="button" class={btn} onclick={() => location.reload()}>Retry</button>
	{/if}
</div>

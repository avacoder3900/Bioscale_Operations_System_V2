<script lang="ts">
	// A failed action's message, shown for 5 seconds.
	let { message = $bindable(null) }: { message?: string | null } = $props();

	$effect(() => {
		if (!message) return;
		const t = setTimeout(() => (message = null), 5000);
		return () => clearTimeout(t);
	});
</script>

{#if message}
	<div
		class="fixed left-1/2 top-4 z-[60] flex w-[min(40rem,calc(100vw-2rem))] -translate-x-1/2 items-start justify-between gap-3 rounded border bg-[var(--color-tron-bg-secondary)] px-4 py-3 text-sm shadow-lg"
		style="border-color: var(--color-tron-red); color: var(--color-tron-red);"
		role="alert"
	>
		<span>{message}</span>
		<button type="button" class="shrink-0 text-xs underline" onclick={() => (message = null)}>Dismiss</button>
	</div>
{/if}

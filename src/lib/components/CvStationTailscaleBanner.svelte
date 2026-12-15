<script lang="ts">
	// Yellow Tailscale warnings at the top of the CV station pages.
	// Text comes from stationTailscaleWarnings() in $lib/server/cv-station-tailscale.
	let { warnings = [] }: { warnings?: string[] } = $props();
</script>

{#if warnings.length}
	<div class="mb-4 space-y-1 rounded border border-[var(--color-tron-yellow,#facc15)] bg-[rgba(250,204,21,0.08)] p-3 text-sm font-semibold text-[var(--color-tron-yellow,#facc15)]" role="alert">
		{#each warnings as w (w)}
			<div>{w}</div>
		{/each}
	</div>
{/if}

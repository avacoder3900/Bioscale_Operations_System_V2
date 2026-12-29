<script lang="ts">
	type Row = { id: string; udi: string; status: string };

	let { data }: { data: { spus: Row[] } } = $props();

	const SHOWN = 60;
	let query = $state('');

	const matches = $derived.by(() => {
		const q = query.trim().toLowerCase();
		return q ? data.spus.filter((s) => s.udi.toLowerCase().includes(q)) : data.spus;
	});
</script>

<div class="flex flex-col gap-3">
	<input class="app-input" type="search" placeholder="Search UDI" autocomplete="off" autocapitalize="off" bind:value={query} />

	<ul class="flex flex-col gap-2">
		{#each matches.slice(0, SHOWN) as spu (spu.id)}
			<li>
				<a class="app-row" href="/app/spu/{spu.id}">
					<span class="truncate font-semibold">{spu.udi}</span>
					<span class="shrink-0 text-sm capitalize" class:servicing={spu.status === 'servicing'}>{spu.status}</span>
				</a>
			</li>
		{/each}
	</ul>

	{#if matches.length === 0}
		<p class="app-muted">No units match.</p>
	{:else if matches.length > SHOWN}
		<p class="app-muted">Showing {SHOWN} of {matches.length}.</p>
	{/if}
</div>

<style>
	.servicing {
		color: var(--color-tron-yellow);
		font-weight: 700;
	}
</style>

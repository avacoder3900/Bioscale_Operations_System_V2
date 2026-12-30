<script lang="ts">
	let { data } = $props();

	const btn = 'inline-flex min-h-11 items-center rounded border border-[var(--color-tron-border)] px-3 text-sm font-semibold text-[var(--color-tron-text-secondary)] hover:text-[var(--color-tron-cyan)]';
	const card = 'space-y-3 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-tertiary)] p-4';
	const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');
	const firstLine = (t: string | null) => (t ?? '').split('\n')[0].slice(0, 140);
</script>

<svelte:head><title>Growth</title></svelte:head>

<div class="space-y-5">
	<div class="flex flex-wrap items-center justify-between gap-3">
		<h2 class="tron-text-primary text-2xl font-bold">Growth</h2>
		<a class={btn} href={`/list/person/${data.meId}/growth`}>My Growth</a>
	</div>

	<div class="grid gap-4 md:grid-cols-2">
		<section class={card} data-growth-people>
			<h3 class="tron-text-primary text-lg font-semibold">Want To Grow In</h3>
			<ul class="space-y-3">
				{#each data.people as p (p.person._id)}
					<li>
						<a class="text-sm font-semibold text-[var(--color-tron-cyan)] hover:underline" href={`/list/person/${p.person._id}/growth`}>{p.person.displayName ?? p.person.username}</a>
						{#if p.updatedAt}<span class="tron-text-muted text-xs"> · {day(p.updatedAt)}</span>{/if}
						<p class="whitespace-pre-wrap break-words text-sm {p.growth ? 'tron-text-primary' : 'tron-text-muted'}">{p.growth || 'Nothing written yet.'}</p>
					</li>
				{/each}
			</ul>
		</section>

		<section class={card} data-growth-holding>
			<h3 class="tron-text-primary text-lg font-semibold">Open In Holding · {data.holdingCount}</h3>
			{#if !data.holding.length}
				<p class="tron-text-muted text-sm">Nothing in holding.</p>
			{:else}
				<ul class="space-y-2">
					{#each data.holding as i (i.id)}
						<li>
							<a class="tron-text-primary break-words text-sm hover:underline" href={`/list/item/${i.id}`}>{i.title}</a>
							{#if i.tags.length}<span class="tron-text-muted text-xs"> · {i.tags.join(', ')}</span>{/if}
							{#if i.description}<p class="tron-text-muted break-words text-xs">{firstLine(i.description)}</p>{/if}
						</li>
					{/each}
				</ul>
				{#if data.holdingCount > data.holding.length}
					<p class="tron-text-muted text-xs">Showing the newest {data.holding.length}. <a class="underline" href="/list/holding">See all</a></p>
				{/if}
			{/if}
		</section>
	</div>
</div>

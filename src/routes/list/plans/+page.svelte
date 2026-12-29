<script lang="ts">
	// Plan index. Plans are filed through the kanban_file_plan tool and are read-only here.
	import { chip } from '$lib/components/list/list-client';

	let { data } = $props();
	const fmt = (d: string) => new Date(d).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
</script>

<header class="flex flex-wrap items-baseline justify-between gap-2">
	<h2 class="tron-text-primary text-2xl font-bold">Plans</h2>
	<p class="tron-text-secondary text-sm">{data.plans.length} {data.plans.length === 1 ? 'Plan' : 'Plans'}</p>
</header>

{#if data.plans.length === 0}
	<p class="tron-text-muted py-8 text-center text-sm">No plans filed yet.</p>
{:else}
	<div class="space-y-2">
		{#each data.plans as p (p._id)}
			<a
				href="/list/plans/{p._id}"
				class="block rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-3 hover:border-[var(--color-tron-cyan)]"
			>
				<div class="flex flex-wrap items-center gap-1.5">
					<span class="tron-text-primary min-w-0 break-words text-base font-bold">{p.title}</span>
					{#if p.version}<span class="{chip} tron-text-muted bg-[var(--color-tron-bg-tertiary)]">{p.version}</span>{/if}
					{#if p.status === 'superseded'}
						<span class="{chip} tron-text-muted bg-[var(--color-tron-bg-tertiary)]">Superseded</span>
					{:else}
						<span class={chip} style="background: rgba(52,211,153,0.15); color: #34d399;">Active</span>
					{/if}
				</div>
				{#if p.context}<p class="tron-text-muted mt-1 break-words text-sm">{p.context}</p>{/if}
				<p class="tron-text-secondary mt-1 flex flex-wrap gap-x-3 text-xs">
					<span>{p.itemsDone}/{p.itemsTotal} Items Done</span>
					<span>{p.authoredBy}</span>
					<span>{fmt(p.createdAt)}</span>
				</p>
			</a>
		{/each}
	</div>
{/if}

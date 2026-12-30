<script lang="ts">
	import { enhance } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import { LIST_STATUS_META, type ListStatus } from '$lib/shared/list-status';
	import ListBanner from '$lib/components/list/ListBanner.svelte';
	import { btn, changeItem, chip } from '$lib/components/list/list-client';

	let { data, form } = $props();
	type Row = { id: string; trackingNumber: string | null; title: string; listStatus: ListStatus; assignee: string | null; tags: string[]; closedAt: string | null; archivedAt: string | null };
	// Local copy so a reopened row leaves at once; re-synced when the load re-runs.
	// svelte-ignore state_referenced_locally
	let rows = $state<Row[]>(data.rows as Row[]);
	$effect(() => {
		rows = data.rows as Row[];
	});
	let error = $state<string | null>(null);
	let busy = $state<Record<string, boolean>>({});
	let reopened = $state<{ id: string; title: string } | null>(null);
	const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '');

	async function reopen(row: Row) {
		if (busy[row.id]) return;
		busy[row.id] = true;
		const before = rows;
		rows = rows.filter((r) => r.id !== row.id);
		const res = await changeItem(row.id, { status: 'on_list' });
		delete busy[row.id];
		if (!res.ok) {
			rows = before;
			error = res.error;
			return;
		}
		reopened = { id: row.id, title: row.title };
		await invalidateAll();
	}
</script>

<ListBanner bind:message={error} />

<header class="flex flex-wrap items-center justify-between gap-2">
	<div class="flex flex-wrap items-baseline gap-x-3">
		<h2 class="tron-text-primary text-2xl font-bold">Archive</h2>
		<p class="tron-text-secondary text-sm">{data.total} {data.total === 1 ? 'Item' : 'Items'}</p>
	</div>
	{#if data.canWrite}
		<form method="POST" action="?/archiveClosed" use:enhance>
			<button type="submit" class={btn}>Archive Done And Dropped</button>
		</form>
	{/if}
</header>

{#if form?.success}
	<p class="tron-text-secondary text-sm" role="status">Archived {form.count} {form.count === 1 ? 'item' : 'items'}.</p>
{/if}
{#if reopened}
	<p class="tron-text-secondary text-sm" role="status" data-reopened>
		Reopened <a class="underline" href="/list/item/{reopened.id}">{reopened.title}</a>.
	</p>
{/if}

{#if rows.length === 0}
	<p class="tron-text-muted py-8 text-center text-sm">Nothing archived.</p>
{:else}
	<ul class="space-y-2">
		{#each rows as row (row.id)}
			<li class="flex items-start gap-2 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-3" data-item-id={row.id}>
				<div class="min-w-0 flex-1">
					<a class="tron-text-primary break-words text-base font-semibold leading-snug hover:underline" href="/list/item/{row.id}">{row.title}</a>
					<div class="mt-1.5 flex flex-wrap items-center gap-1.5">
						{#if row.trackingNumber}<span class="tron-text-muted text-xs">{row.trackingNumber}</span>{/if}
						<span class={chip} style="background: {LIST_STATUS_META[row.listStatus].color}22; color: {LIST_STATUS_META[row.listStatus].color};">{LIST_STATUS_META[row.listStatus].label}</span>
						{#if row.assignee}<span class="tron-text-secondary text-xs">{row.assignee}</span>{/if}
						{#if row.closedAt}<span class="tron-text-muted text-xs">{day(row.closedAt)}</span>{/if}
						{#each row.tags.slice(0, 3) as tag (tag)}<span class="{chip} tron-text-secondary bg-[var(--color-tron-bg-tertiary)]">{tag}</span>{/each}
					</div>
				</div>
				{#if data.canWrite}
					<button type="button" class="{btn} shrink-0" disabled={busy[row.id]} onclick={() => reopen(row)}>Reopen</button>
				{/if}
			</li>
		{/each}
	</ul>
{/if}

{#if data.nextBefore}
	<div class="flex justify-center">
		<a class={btn} href="/list/archive?before={encodeURIComponent(data.nextBefore)}">Load More</a>
	</div>
{/if}

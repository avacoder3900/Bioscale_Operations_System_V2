<script lang="ts">
	import { invalidateAll } from '$app/navigation';
	import ListBoard from '$lib/components/list/ListBoard.svelte';
	import ListBanner from '$lib/components/list/ListBanner.svelte';
	import QuickAdd from '$lib/components/list/QuickAdd.svelte';
	import type { GoalRef } from '$lib/shared/goals';
	import { btn, btnPrimary, field, giveMany, personName, type ListItem, type Person } from '$lib/components/list/list-client';

	let { data } = $props();
	const items = $derived(data.items as ListItem[]);
	const people = $derived(data.people as Person[]);
	let error = $state<string | null>(null);
	type Tab = 'next' | 'later' | 'flagged';
	const tab = $derived(data.tab as Tab);
	const counts = $derived(data.counts as Record<Tab, number>);
	const TABS: { key: Tab; label: string }[] = [
		{ key: 'next', label: 'Next' },
		{ key: 'later', label: 'Later' },
		{ key: 'flagged', label: 'Flagged' }
	];
	const tabHref = (t: Tab, needs = false) => `/list/holding?tab=${t}${needs ? '&needs=1' : ''}`;

	// Bulk give (managers): pick rows, then one request.
	const bulk = $derived(data.canWrite && data.isManager);
	let selected = $state<string[]>([]);
	let giveTo = $state('');
	let pin = $state(false);
	let note = $state('');
	let busy = $state(false);
	let result = $state<{ text: string; failed: string[] } | null>(null);
	// Only rows still on the page count.
	const chosen = $derived(selected.filter((id) => items.some((i) => i.id === id)));

	async function give(e: SubmitEvent) {
		e.preventDefault();
		if (!giveTo || !chosen.length || busy) return;
		busy = true;
		const titles = new Map(items.map((i) => [i.id, i.title]));
		const who = people.find((p) => p._id === giveTo);
		const res = await giveMany(chosen, giveTo, { ...(pin ? { pin: true } : {}), ...(note.trim() ? { note: note.trim() } : {}) });
		busy = false;
		if (!res.ok) {
			error = res.error;
			return;
		}
		const n = res.data.items.length;
		result = {
			text: `Gave ${n} ${n === 1 ? 'item' : 'items'} to ${who ? personName(who) : 'them'}.`,
			failed: res.data.failed.map((f) => `${titles.get(f.id) ?? f.id}: ${f.error}`)
		};
		selected = [];
		note = '';
		pin = false;
		await invalidateAll();
	}
</script>

<ListBanner bind:message={error} />

<header class="flex flex-wrap items-baseline justify-between gap-2">
	<h2 class="tron-text-primary text-2xl font-bold">Loose Work</h2>
	<div class="flex flex-wrap items-center gap-2">
		{#if data.needsDetailCount || data.needsOnly}
			<a
				class="{btn} {data.needsOnly ? 'border-[var(--color-tron-cyan)] text-[var(--color-tron-cyan)]' : ''}"
				href={tabHref(tab, !data.needsOnly)}
				aria-current={data.needsOnly ? 'true' : undefined}
				data-needs-filter
			>
				Needs Detail <span class="tron-text-muted ml-1.5 text-xs">{data.needsDetailCount}</span>
			</a>
		{/if}
		<p class="tron-text-secondary text-sm">{data.total} {data.total === 1 ? 'Item' : 'Items'}</p>
	</div>
</header>

<p class="text-sm" data-queued-line>
	<a class="tron-text-secondary underline hover:text-[var(--color-tron-cyan)]" href="/list/goals">{data.queuedCount} Queued Under Goals</a>
</p>

<nav class="flex gap-2" aria-label="Distance" data-loose-tabs>
	{#each TABS as t (t.key)}
		<a class="{btn} flex-1 {tab === t.key ? 'border-[var(--color-tron-cyan)] text-[var(--color-tron-cyan)]' : ''}" href={tabHref(t.key)} aria-current={tab === t.key ? 'page' : undefined} data-loose-tab={t.key}>
			{t.label} <span class="tron-text-muted ml-1.5 text-xs">{counts[t.key]}</span>
		</a>
	{/each}
</nav>

{#if data.canWrite}
	<QuickAdd {people} meId={data.me.id} defaultTo="holding" isManager={data.isManager} onadded={invalidateAll} onerror={(m) => (error = m)} />
{/if}

{#if result}
	<div class="rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] px-3 py-2 text-sm" role="status" data-give-result>
		<div class="flex items-start justify-between gap-2">
			<p class="tron-text-secondary">{result.text}</p>
			<button type="button" class="tron-text-muted text-xs underline" onclick={() => (result = null)}>Dismiss</button>
		</div>
		{#if result.failed.length}
			<ul class="mt-1 list-disc pl-5" style="color: var(--color-tron-red);">
				{#each result.failed as f (f)}<li class="break-words">{f}</li>{/each}
			</ul>
		{/if}
	</div>
{/if}

<ListBoard
	allowedWorkAreas={data.allowedWorkAreas}
	{items}
	{people}
	meId={data.me.id}
	canWrite={data.canWrite}
	isManager={data.isManager}
	selectable={bulk}
	goals={data.goals as GoalRef[]}
	looseTab={tab}
	bind:selected
	flat
	inlineActions
	emptyText={data.needsOnly ? 'Every loose task here has the detail it needs.' : data.triageClosed ? 'Loose work is clear. Your triage item was closed.' : tab === 'flagged' ? 'Nothing is flagged.' : 'Nothing here.'}
	onerror={(m) => (error = m)}
/>

{#if bulk && chosen.length}
	<form
		class="sticky bottom-2 z-40 flex flex-wrap items-center gap-2 rounded-lg border border-[var(--color-tron-cyan)] bg-[var(--color-tron-bg-secondary)] p-3 shadow-lg"
		onsubmit={give}
		data-bulk-give
	>
		<select class="{field} min-w-0 flex-1 basis-40" aria-label="Give To" bind:value={giveTo}>
			<option value="" disabled>Give {chosen.length} To…</option>
			{#each people as p (p._id)}
				<option value={p._id}>{personName(p)}</option>
			{/each}
		</select>
		<label class="tron-text-secondary flex min-h-11 items-center gap-2 text-sm">
			<input type="checkbox" bind:checked={pin} />
			And Pin
		</label>
		<input class="{field} min-w-0 flex-1 basis-40" type="text" maxlength="200" placeholder="Note" aria-label="Note" bind:value={note} autocomplete="off" />
		<button type="submit" class={btnPrimary} disabled={!giveTo || busy}>Give {chosen.length}</button>
		<button type="button" class={btn} onclick={() => (selected = [])}>Clear</button>
	</form>
{/if}

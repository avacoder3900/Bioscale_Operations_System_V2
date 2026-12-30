<script lang="ts">
	import { invalidateAll } from '$app/navigation';
	import ListBoard from '$lib/components/list/ListBoard.svelte';
	import ListBanner from '$lib/components/list/ListBanner.svelte';
	import QuickAdd from '$lib/components/list/QuickAdd.svelte';
	import RankLine from '$lib/components/list/RankLine.svelte';
	import PairingHint from '$lib/components/list/PairingHint.svelte';
	import LoadLine from '$lib/components/list/LoadLine.svelte';
	import type { GoalRef } from '$lib/shared/goals';
	import type { GoalCaps } from '$lib/components/list/goals-client';
	import WaitingStrip from '$lib/components/voice/WaitingStrip.svelte';
	import EodReminder from '$lib/components/voice/EodReminder.svelte';
	import type { ListItem, ListOrder, Pairing, Person, SuggestedPair } from '$lib/components/list/list-client';

	let { data } = $props();
	const items = $derived(data.items as ListItem[]);
	const people = $derived(data.people as Person[]);
	let error = $state<string | null>(null);

	const count = (s: string) => items.filter((i) => i.listStatus === s).length;
	const day = $derived(
		new Date(`${data.today}T12:00:00Z`).toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'UTC' })
	);
</script>

<ListBanner bind:message={error} />

<!-- Voice package (PRD 06): both fetch their own data and render nothing when there is nothing to show. -->
<EodReminder />
<WaitingStrip onchange={invalidateAll} />

<header class="space-y-1">
	<div class="flex flex-wrap items-baseline justify-between gap-2">
		<h2 class="tron-text-primary text-2xl font-bold">My List</h2>
		<p class="tron-text-muted text-sm">{day}</p>
	</div>
	<p class="tron-text-secondary text-sm"><LoadLine now={data.load.now} goals={data.load.goals} caps={data.caps as GoalCaps} /></p>
	<p class="tron-text-secondary text-sm">
		{count('doing')} Doing · {count('on_list')} On List · {count('waiting')} Waiting ·
		<a class="underline hover:text-[var(--color-tron-cyan)]" href="/list/holding">{data.holdingCount} Loose</a>
	</p>
	<RankLine {items} order={data.order as ListOrder} userId="me" canRank={data.canWrite} />
	{#if data.activityLine}<p class="tron-text-muted text-sm" data-activity-line>{data.activityLine}</p>{/if}
</header>

{#if data.canWrite}
	<QuickAdd {people} meId={data.me.id} defaultTo="me" isManager={data.isManager} goals={data.myGoals as GoalRef[]} onadded={invalidateAll} onerror={(m) => (error = m)} />
{/if}

<PairingHint
	pairing={data.pairing as Pairing}
	ownerId={data.me.id}
	today={data.today}
	canWrite={data.canWrite}
	canSpawn={data.canSpawn}
	onerror={(m) => (error = m)}
/>

<ListBoard
	allowedWorkAreas={data.allowedWorkAreas}
	order={data.order as ListOrder}
	isManager={data.isManager}
	pairs={data.pairs as SuggestedPair[]}
	{items}
	{people}
	meId={data.me.id}
	canWrite={data.canWrite}
	ownerId={data.me.id}
	byGoal
	goalOrder={data.goalOrder as string[]}
	emptyText="Nothing on your list. Add something above or take an item from Loose Work."
	onerror={(m) => (error = m)}
/>

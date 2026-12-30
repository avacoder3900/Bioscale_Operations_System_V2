<script lang="ts">
	import { invalidateAll } from '$app/navigation';
	import ListBoard from '$lib/components/list/ListBoard.svelte';
	import ListBanner from '$lib/components/list/ListBanner.svelte';
	import QuickAdd from '$lib/components/list/QuickAdd.svelte';
	import RankLine from '$lib/components/list/RankLine.svelte';
	import PairingHint from '$lib/components/list/PairingHint.svelte';
	import LoadLine from '$lib/components/list/LoadLine.svelte';
	import type { GoalCaps } from '$lib/components/list/goals-client';
	import { personName, type ListItem, type ListOrder, type Pairing, type Person, type SuggestedPair } from '$lib/components/list/list-client';

	let { data } = $props();
	const items = $derived(data.items as ListItem[]);
	const people = $derived(data.people as Person[]);
	const person = $derived(data.person as Person | null);
	let error = $state<string | null>(null);

	const count = (s: string) => items.filter((i) => i.listStatus === s).length;
</script>

<ListBanner bind:message={error} />

{#if !person}
	<p class="tron-text-muted py-8 text-center text-sm">
		Person not found. <a class="underline" href="/list/team">Team</a>
	</p>
{:else}
	<header class="space-y-1">
		<h2 class="tron-text-primary text-2xl font-bold">{personName(person)}'s List</h2>
		<p class="tron-text-secondary text-sm"><LoadLine now={data.load.now} goals={data.load.goals} caps={data.caps as GoalCaps} /></p>
		<p class="tron-text-secondary text-sm">{count('doing')} Doing · {count('on_list')} On List · {count('waiting')} Waiting</p>
		<RankLine {items} order={data.order as ListOrder} userId={person._id} canRank={data.canWrite && data.isManager} />
		{#if data.activityLine}<p class="tron-text-muted text-sm" data-activity-line>{data.activityLine}</p>{/if}
		{#if data.isManager}<p class="text-sm"><a class="text-[var(--color-tron-cyan)] hover:underline" href={`/list/person/${person._id}/growth`}>Growth</a></p>{/if}
	</header>

	{#if data.canWrite}
		{#key person._id}
			<QuickAdd {people} meId={data.me.id} defaultTo={person._id} isManager={data.isManager} onadded={invalidateAll} onerror={(m) => (error = m)} />
		{/key}
	{/if}

	<PairingHint pairing={data.pairing as Pairing} ownerId={person._id} today={data.today} canWrite={data.canWrite} onerror={(m) => (error = m)} />

	<ListBoard
		allowedWorkAreas={data.allowedWorkAreas}
		order={data.order as ListOrder}
		isManager={data.isManager}
		pairs={data.pairs as SuggestedPair[]}
		{items}
		{people}
		meId={data.me.id}
		canWrite={data.canWrite}
		ownerId={person._id}
		byGoal
		goalOrder={data.goalOrder as string[]}
		emptyText="Nothing on this list."
		onerror={(m) => (error = m)}
	/>
{/if}

<script lang="ts">
	import { LIST_STATUS_META } from '$lib/shared/list-status';
	import { invalidateAll } from '$app/navigation';
	import ListBanner from '$lib/components/list/ListBanner.svelte';
	import { btn, chip, personName, rankAll, type ListItem, type Person } from '$lib/components/list/list-client';

	let { data } = $props();
	type Row = {
		user: Person;
		open: number;
		doing: number;
		waiting: number;
		oldestDays: number;
		items: ListItem[];
		agentDoing: number;
		handsOnDoing: number;
		rankedAt: string | null;
	};
	let error = $state<string | null>(null);
	let ranking = $state(false);
	let ranked = $state<string | null>(null);
	const usd = (n: number) => '$' + n.toFixed(2);
	const time = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

	async function rankEveryone() {
		if (ranking) return;
		ranking = true;
		ranked = null;
		const res = await rankAll();
		if (res.ok) ranked = `Ranked ${res.data.people} ${res.data.people === 1 ? 'list' : 'lists'}, ${res.data.items} items.`;
		else error = res.error;
		await invalidateAll();
		ranking = false;
	}
	const team = $derived(data.team as Row[]);
	const card =
		'block rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-3 hover:border-[var(--color-tron-cyan)]';
	const ageStyle = (days: number) =>
		days >= 7 ? 'color: var(--color-tron-red);' : days >= 3 ? 'color: #f59e0b;' : 'color: var(--color-tron-text-secondary);';
</script>

<ListBanner bind:message={error} />

<header class="flex flex-wrap items-center justify-between gap-2">
	<h2 class="tron-text-primary text-2xl font-bold">Team</h2>
	{#if data.isManager}
		<div class="flex flex-wrap items-center gap-2">
			{#if data.rankCost}
				<span class="tron-text-muted text-sm" data-rank-cost>{usd(data.rankCost.spentUsd)} of {usd(data.rankCost.capUsd)}</span>
			{/if}
			{#if data.canWrite}
				<button type="button" class={btn} disabled={ranking} onclick={rankEveryone}>{ranking ? 'Ranking…' : 'Rank All Now'}</button>
			{/if}
		</div>
	{/if}
</header>
{#if ranked}<p class="tron-text-secondary text-sm" role="status">{ranked}</p>{/if}

{#if team.length === 0}
	<p class="tron-text-muted py-8 text-center text-sm">No one has items yet.</p>
{/if}

<div class="space-y-2">
	{#each team as row (row.user._id)}
		<a class={card} href={row.user._id === data.me.id ? '/list' : `/list/person/${row.user._id}`}>
			<div class="flex flex-wrap items-baseline justify-between gap-2">
				<p class="tron-text-primary text-base font-bold">{personName(row.user)}</p>
				<p class="tron-text-secondary text-sm">
					{row.doing} Doing · {row.open - row.doing - row.waiting} On List · {row.waiting} Waiting
				</p>
			</div>
			{#if row.open}
				<p class="mt-0.5 flex flex-wrap gap-x-3 text-xs">
					<span style={ageStyle(row.oldestDays)}>Oldest {row.oldestDays}d</span>
					<span class="tron-text-secondary" data-pairing-counts>Agent {row.agentDoing} · Hands On {row.handsOnDoing}</span>
					{#if row.rankedAt}<span class="tron-text-muted">Ranked {time(row.rankedAt)}</span>{/if}
				</p>
				<ul class="mt-2 space-y-1">
					{#each row.items as item (item.id)}
						<li class="flex items-center gap-2 text-sm">
							<span class="{chip} shrink-0" style="background: {LIST_STATUS_META[item.listStatus].color}22; color: {LIST_STATUS_META[item.listStatus].color};">
								{LIST_STATUS_META[item.listStatus].label}
							</span>
							<span class="tron-text-secondary min-w-0 truncate">{item.title}</span>
						</li>
					{/each}
				</ul>
			{/if}
		</a>
	{/each}
	<a class={card} href="/list/holding">
		<div class="flex items-baseline justify-between gap-2">
			<p class="tron-text-primary text-base font-bold">Holding</p>
			<p class="tron-text-secondary text-sm">{data.holdingCount} {data.holdingCount === 1 ? 'Item' : 'Items'}</p>
		</div>
	</a>
</div>

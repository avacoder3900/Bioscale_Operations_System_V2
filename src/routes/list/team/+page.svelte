<script lang="ts">
	import { LIST_STATUS_META } from '$lib/shared/list-status';
	import { invalidateAll } from '$app/navigation';
	import ListBanner from '$lib/components/list/ListBanner.svelte';
	import LoadLine from '$lib/components/list/LoadLine.svelte';
	import type { GoalRef } from '$lib/shared/goals';
	import type { GoalCaps } from '$lib/components/list/goals-client';
	import { btn, chip, fixHref, personName, rankAll, type ListItem, type Person } from '$lib/components/list/list-client';

	let { data } = $props();
	type Row = {
		user: Person;
		open: number;
		doing: number;
		waiting: number;
		oldestDays: number;
		items: (Pick<ListItem, 'id' | 'trackingNumber' | 'title' | 'listStatus' | 'daysOnList' | 'waitingOn' | 'managerPinned' | 'needs' | 'needsText'> & { goalNumber: string | null })[];
		/** PRD 24 R24: load against the soft caps, and the goals this person's open items serve. */
		load: { now: number; goals: number };
		goals: GoalRef[];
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
	// PRD 14 A2: show only the items the task standard flags.
	let needsOnly = $state(false);
	const team = $derived(
		(data.team as Row[]).map((row) => (needsOnly ? { ...row, items: row.items.filter((i) => i.needs.length) } : row)).filter((row) => !needsOnly || row.items.length)
	);
	const card =
		'block rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-3 hover:border-[var(--color-tron-cyan)]';
	// A person's card holds one link per item, so the card itself is not a link.
	const personCard = 'rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-3';
	const ageStyle = (days: number) =>
		days >= 7 ? 'color: var(--color-tron-red);' : days >= 3 ? 'color: #f59e0b;' : 'color: var(--color-tron-text-secondary);';
</script>

<ListBanner bind:message={error} />

<header class="flex flex-wrap items-center justify-between gap-2">
	<h2 class="tron-text-primary text-2xl font-bold">Team</h2>
	{#if data.needsDetailCount || needsOnly}
		<button type="button" class="{btn} {needsOnly ? 'border-[var(--color-tron-cyan)] text-[var(--color-tron-cyan)]' : ''}" aria-pressed={needsOnly} onclick={() => (needsOnly = !needsOnly)} data-needs-filter>
			Needs Detail <span class="tron-text-muted ml-1.5 text-xs">{data.needsDetailCount}</span>
		</button>
	{/if}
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
	<p class="tron-text-muted py-8 text-center text-sm">{needsOnly ? 'Every item has the detail it needs.' : 'No one has items yet.'}</p>
{/if}

<div class="space-y-2">
	{#each team as row (row.user._id)}
		<section class={personCard} data-team-person={row.user._id}>
			<a class="group flex flex-wrap items-baseline justify-between gap-2" href={row.user._id === data.me.id ? '/list' : `/list/person/${row.user._id}`}>
				<p class="tron-text-primary text-base font-bold group-hover:text-[var(--color-tron-cyan)]">
					{personName(row.user)}
					<span class="tron-text-muted text-sm font-normal" data-open-count>{row.open} Open</span>
				</p>
				<p class="tron-text-secondary text-sm">
					{row.doing} Doing · {row.open - row.doing - row.waiting} On List · {row.waiting} Waiting
				</p>
			</a>
			<p class="tron-text-secondary mt-0.5 text-xs"><LoadLine now={row.load.now} goals={row.load.goals} caps={data.caps as GoalCaps} /></p>
			{#if row.goals.length}
				<p class="mt-1 flex flex-wrap gap-1.5" data-person-goals>
					{#each row.goals as g (g.id)}
						<a class="{chip} max-w-full border border-[var(--color-tron-border)] tron-text-secondary hover:border-[var(--color-tron-cyan)] hover:text-[var(--color-tron-cyan)]" href="/list/goals/{encodeURIComponent(g.id)}" title={g.title}>
							<span class="truncate">{g.number ?? g.title}</span>
						</a>
					{/each}
				</p>
			{/if}
			{#if row.open}
				<p class="mt-0.5 flex flex-wrap gap-x-3 text-xs">
					<span style={ageStyle(row.oldestDays)}>Oldest {row.oldestDays}d</span>
					<span class="tron-text-secondary" data-pairing-counts>Agent {row.agentDoing} · Hands On {row.handsOnDoing}</span>
					{#if row.rankedAt}<span class="tron-text-muted">Ranked {time(row.rankedAt)}</span>{/if}
				</p>
				<ul class="mt-2 divide-y divide-[var(--color-tron-border)]">
					{#each row.items as item (item.id)}
						<li>
							<a class="flex items-center gap-2 rounded px-1 py-1 text-sm hover:bg-[var(--color-tron-bg-tertiary)]" href={needsOnly ? fixHref(item) : `/list/item/${item.id}`} data-team-item={item.id}>
								<span class="{chip} w-16 shrink-0 justify-center" style="background: {LIST_STATUS_META[item.listStatus].color}22; color: {LIST_STATUS_META[item.listStatus].color};">
									{LIST_STATUS_META[item.listStatus].label}
								</span>
								<span class="tron-text-secondary min-w-0 flex-1 truncate" title={item.title}>{item.title}</span>
								{#if item.needsText}<span class="tron-text-muted {needsOnly ? '' : 'hidden sm:inline'} max-w-56 shrink-0 truncate text-xs" title={item.needsText} data-needs={item.needs.join(',')}>{item.needsText}</span>{/if}
								{#if item.managerPinned}<span class="tron-text-muted shrink-0 text-xs">Pinned</span>{/if}
								{#if item.listStatus === 'waiting' && item.waitingOn}
									<span class="tron-text-muted hidden max-w-40 shrink-0 truncate text-xs sm:inline">On {item.waitingOn}</span>
								{/if}
								{#if item.goalNumber}<span class="tron-text-muted shrink-0 font-mono text-xs" data-item-goal>{item.goalNumber}</span>{/if}
								{#if item.trackingNumber}<span class="tron-text-muted hidden shrink-0 font-mono text-xs sm:inline">{item.trackingNumber}</span>{/if}
								<span class="w-8 shrink-0 text-right text-xs" style={ageStyle(item.daysOnList)}>{item.daysOnList}d</span>
							</a>
						</li>
					{/each}
				</ul>
			{/if}
		</section>
	{/each}
	<a class={card} href="/list/holding">
		<div class="flex items-baseline justify-between gap-2">
			<p class="tron-text-primary text-base font-bold">Loose Work</p>
			<p class="tron-text-secondary text-sm">{data.holdingCount} {data.holdingCount === 1 ? 'Item' : 'Items'}</p>
		</div>
	</a>
</div>

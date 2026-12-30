<script lang="ts">
	// A list of items in sections, with every action wired to the list API. Used by my list,
	// a person's list (sectioned) and holding (flat). Re-order by the arrow buttons or by drag.
	import { invalidateAll } from '$app/navigation';
	import ListItemRow from './ListItemRow.svelte';
	import type { GoalRef } from '$lib/shared/goals';
	import { groupByGoal as groupRows, groupKeyOf } from './goals-client';
	import { bracketRows, changeItem, inView, optimisticRows, reorder, type ItemChange, type ListItem, type ListOrder, type ListView, type Person, type SuggestedPair } from './list-client';

	let {
		items,
		people = [],
		meId,
		canWrite = false,
		ownerId = null,
		flat = false,
		emptyText = 'Nothing Here.',
		order = 'hand',
		isManager = false,
		selectable = false,
		selected = $bindable([]),
		allowedWorkAreas = null,
		inlineActions = false,
		pairs = [],
		goals = [],
		looseTab = null,
		byGoal = false,
		goalOrder = [],
		onerror
	}: {
		items: ListItem[];
		people?: Person[];
		meId: string;
		canWrite?: boolean;
		/** Whose list this is; set to allow re-ordering. */
		ownerId?: string | null;
		/** One plain list (holding) instead of sections. */
		flat?: boolean;
		emptyText?: string;
		/** How the list is ordered: 'ai' shows scores and reasons, 'hand' hides them (PRD 13 R15). */
		order?: ListOrder;
		isManager?: boolean;
		/** Checkboxes on rows, for a bulk give (holding). */
		selectable?: boolean;
		selected?: string[];
		/** Work areas the viewer may start a session in (for the edit sheet's picker). */
		allowedWorkAreas?: readonly string[] | null;
		/** Rows put their action buttons on the title's line (holding). */
		inlineActions?: boolean;
		/** PRD 14 E1: agent + hands-on pairs to bracket in the On List section. */
		pairs?: SuggestedPair[];
		/** Loose Work (PRD 24 R18): open goals a row can be attached to, and the tab the rows are on. */
		goals?: GoalRef[];
		looseTab?: 'next' | 'later' | 'flagged' | null;
		/** Open rows under one heading per goal, then Routine, then No Goal (PRD 24 R20). */
		byGoal?: boolean;
		/** Open goals' ids by distance then rank, for the order of the headings. */
		goalOrder?: string[];
		onerror?: (message: string) => void;
	} = $props();

	// Local copy so a move shows at once; re-synced whenever the load re-runs.
	// svelte-ignore state_referenced_locally
	let rows = $state<ListItem[]>(items);
	$effect(() => {
		rows = items;
	});
	let busyIds = $state<Record<string, boolean>>({});
	let doneOpen = $state(false);
	let dragId = $state<string | null>(null);

	const SECTIONS = [
		{ key: 'doing', label: 'Doing' },
		{ key: 'on_list', label: 'On List' },
		{ key: 'waiting', label: 'Waiting' }
	] as const;
	const by = (status: string) => rows.filter((i) => i.listStatus === status);
	// Grouped by goal: inside a group the rows keep the section order (Doing, On List, Waiting) and their order in it.
	const groups = $derived(byGoal && !flat ? groupRows(SECTIONS.flatMap((s) => by(s.key)), goalOrder) : []);
	/** The rows a row can trade places with: same status, and under the same heading when grouped. */
	const peersOf = (item: ListItem) => rows.filter((r) => r.listStatus === item.listStatus && (!byGoal || groupKeyOf(r) === groupKeyOf(item)));
	const done = $derived(rows.filter((i) => i.listStatus === 'done'));
	const showScores = $derived(
		!flat && order === 'ai' && rows.some((i) => i.listPriority !== null && i.listStatus !== 'done' && i.listStatus !== 'dropped')
	);
	function toggle(id: string, on: boolean) {
		selected = on ? [...selected.filter((x) => x !== id), id] : selected.filter((x) => x !== id);
	}
	const openCount = $derived(rows.filter((i) => i.listStatus !== 'done' && i.listStatus !== 'dropped').length);

	const view = $derived<ListView>(flat ? { kind: 'holding' } : ownerId ? { kind: 'person', ownerId } : { kind: 'any' });

	/** Optimistic (PRD 04 §8.1): the row moves at once, the server's item replaces it, a failure puts it back. */
	async function change(id: string, body: ItemChange) {
		if (busyIds[id]) return;
		const before = rows.find((r) => r.id === id);
		if (!before) return;
		const at = rows.indexOf(before);
		busyIds[id] = true;
		rows = optimisticRows(rows, id, body, { meId, people, view });
		const res = await changeItem(id, body);
		if (res.ok) {
			const item = res.data.item;
			const here = inView(item, view);
			rows = rows.some((r) => r.id === id)
				? rows.flatMap((r) => (r.id === id ? (here ? [item] : []) : [r]))
				: here
					? [...rows.slice(0, at), item, ...rows.slice(at)]
					: rows;
			delete busyIds[id];
			// Settle order, counts and the other sections from the server.
			await invalidateAll();
		} else {
			rows = rows.some((r) => r.id === id) ? rows.map((r) => (r.id === id ? before : r)) : [...rows.slice(0, at), before, ...rows.slice(at)];
			delete busyIds[id];
			onerror?.(res.error);
		}
	}

	/** A change made inside the row (deliverables): take the server's item as it is. */
	function replace(item: ListItem) {
		rows = rows.map((r) => (r.id === item.id ? item : r));
	}

	async function saveOrder(next: ListItem[], previous: ListItem[]) {
		if (!ownerId) return;
		rows = next;
		const ids = SECTIONS.flatMap((s) => next.filter((i) => i.listStatus === s.key).map((i) => i.id));
		const res = await reorder(ownerId, ids);
		if (!res.ok) {
			rows = previous;
			onerror?.(res.error);
		}
		await invalidateAll();
	}

	/** Put `id` just before `beforeId` (or at the end of its section when null). Both are in the same section. */
	function place(id: string, beforeId: string | null) {
		if (id === beforeId) return;
		const previous = rows;
		const moving = rows.find((r) => r.id === id);
		if (!moving) return;
		const without = rows.filter((r) => r.id !== id);
		let at = beforeId ? without.findIndex((r) => r.id === beforeId) : -1;
		if (at < 0) {
			// After the last row of the same section.
			at = without.reduce((last, r, i) => (r.listStatus === moving.listStatus ? i + 1 : last), without.length);
		}
		saveOrder([...without.slice(0, at), moving, ...without.slice(at)], previous);
	}

	function move(id: string, dir: -1 | 1) {
		const me = rows.find((r) => r.id === id);
		if (!me) return;
		const peers = peersOf(me);
		const target = peers[peers.findIndex((r) => r.id === id) + dir];
		if (!target) return;
		// Land just before the neighbour above, or just after the neighbour below.
		const without = rows.filter((r) => r.id !== id);
		const at = without.indexOf(target) + (dir === 1 ? 1 : 0);
		saveOrder([...without.slice(0, at), me, ...without.slice(at)], rows);
	}

	function dropOn(target: ListItem) {
		const moving = rows.find((r) => r.id === dragId);
		dragId = null;
		if (!moving || moving.id === target.id || moving.listStatus !== target.listStatus) return;
		if (byGoal && groupKeyOf(moving) !== groupKeyOf(target)) return;
		place(moving.id, target.id);
	}
</script>

{#snippet row(item: ListItem, i: number, count: number, sortable: boolean)}
	<div
		role="listitem"
		draggable={sortable && count > 1}
		ondragstart={(e) => {
			dragId = item.id;
			e.dataTransfer?.setData('text/plain', item.id);
		}}
		ondragover={(e) => {
			if (dragId && sortable) e.preventDefault();
		}}
		ondrop={(e) => {
			e.preventDefault();
			if (sortable) dropOn(item);
		}}
		ondragend={() => (dragId = null)}
		class="{dragId === item.id ? 'opacity-40' : ''} {selectable ? 'flex items-start gap-2' : ''}"
	>
		{#if selectable}
			<label class="flex min-h-11 w-9 shrink-0 items-center justify-center">
				<input
					type="checkbox"
					class="h-5 w-5"
					aria-label="Select {item.title}"
					checked={selected.includes(item.id)}
					onchange={(e) => toggle(item.id, e.currentTarget.checked)}
				/>
			</label>
		{/if}
		<div class={selectable ? 'min-w-0 flex-1' : ''}>
		<ListItemRow
			{item}
			{people}
			{meId}
			{canWrite}
			showOwner={flat}
			showStatus={byGoal && !flat}
			{goals}
			{looseTab}
			busy={!!busyIds[item.id]}
			onchange={change}
			onmove={sortable ? move : undefined}
			canMoveUp={i > 0}
			canMoveDown={i < count - 1}
			{showScores}
			{isManager}
			{allowedWorkAreas}
			{inlineActions}
			onreplace={replace}
			{onerror}
		/>
		</div>
	</div>
{/snippet}

{#if flat}
	{#if rows.length === 0}
		<p class="tron-text-muted py-8 text-center text-sm">{emptyText}</p>
	{:else}
		<div class="space-y-2" role="list">
			{#each rows as item, i (item.id)}
				{@render row(item, i, rows.length, false)}
			{/each}
		</div>
	{/if}
{:else}
	{#if openCount === 0}
		<p class="tron-text-muted py-8 text-center text-sm">{emptyText}</p>
	{/if}
	{#each groups as g (g.key)}
		<section class="space-y-2" data-goal-group={g.key}>
			<h3 class="flex items-baseline gap-2 text-sm font-bold">
				{#if g.goal}
					<a class="tron-text-secondary min-w-0 break-words hover:text-[var(--color-tron-cyan)]" href="/list/goals/{encodeURIComponent(g.goal.id)}">
						{#if g.goal.number}<span class="tron-text-muted mr-1 font-mono text-xs font-medium">{g.goal.number}</span>{/if}{g.goal.title}
					</a>
				{:else}
					<span class="tron-text-secondary uppercase tracking-wide">{g.label}</span>
				{/if}
				<span class="tron-text-muted shrink-0 text-xs font-medium">{g.items.length}</span>
			</h3>
			<div class="space-y-2" role="list">
				{#each bracketRows(g.items, pairs) as b (b.key)}
					{#if b.pair}
						<div class="space-y-2 rounded-l-lg border-l-2 border-[var(--color-tron-cyan)] pl-2" data-pair={b.key}>
							<p class="tron-text-muted text-xs" data-pair-text>{b.pair.text}</p>
							{#each b.items as item (item.id)}
								{@const peers = peersOf(item)}
								{@render row(item, peers.indexOf(item), peers.length, !!ownerId && canWrite)}
							{/each}
						</div>
					{:else}
						{@const peers = peersOf(b.items[0])}
						{@render row(b.items[0], peers.indexOf(b.items[0]), peers.length, !!ownerId && canWrite)}
					{/if}
				{/each}
			</div>
		</section>
	{/each}
	{#each byGoal ? [] : SECTIONS as s (s.key)}
		{@const list = by(s.key)}
		{#if list.length}
			<section class="space-y-2">
				<h3 class="tron-text-secondary flex items-baseline gap-2 text-sm font-bold uppercase tracking-wide">
					{s.label}
					<span class="tron-text-muted text-xs font-medium">{list.length}</span>
				</h3>
				<div class="space-y-2" role="list">
					{#each bracketRows(list, s.key === 'on_list' ? pairs : []) as g (g.key)}
						{#if g.pair}
							<div class="space-y-2 rounded-l-lg border-l-2 border-[var(--color-tron-cyan)] pl-2" data-pair={g.key}>
								<p class="tron-text-muted text-xs" data-pair-text>{g.pair.text}</p>
								{#each g.items as item (item.id)}
									{@render row(item, list.indexOf(item), list.length, !!ownerId && canWrite)}
								{/each}
							</div>
						{:else}
							{@render row(g.items[0], list.indexOf(g.items[0]), list.length, !!ownerId && canWrite)}
						{/if}
					{/each}
				</div>
			</section>
		{/if}
	{/each}
	{#if done.length}
		<section class="space-y-2">
			<button
				type="button"
				class="tron-text-secondary flex min-h-11 w-full items-center gap-2 text-left text-sm font-bold uppercase tracking-wide"
				aria-expanded={doneOpen}
				onclick={() => (doneOpen = !doneOpen)}
			>
				Done Today
				<span class="tron-text-muted text-xs font-medium">{done.length}</span>
				<span class="tron-text-muted ml-auto text-xs">{doneOpen ? 'Hide' : 'Show'}</span>
			</button>
			{#if doneOpen}
				<div class="space-y-2" role="list">
					{#each done as item, i (item.id)}
						{@render row(item, i, done.length, false)}
					{/each}
				</div>
			{/if}
		</section>
	{/if}
{/if}

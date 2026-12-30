<script lang="ts">
	// The item page's "Goal" line (hub PRD 24 R25): the goal as a link; management or the goal's owner can change it,
	// and for a task still queued under the goal, who it is planned for.
	import { invalidateAll } from '$app/navigation';
	import type { GoalRef } from '$lib/shared/goals';
	import { btn, field, personName, type ListItem, type Person } from './list-client';
	import { goalLabel, nameOf, setItemGoalFields } from './goals-client';

	let {
		item,
		people = [],
		choices = [],
		canEdit = false,
		onerror
	}: {
		item: ListItem;
		people?: Person[];
		/** Open goals the viewer may put this item under. */
		choices?: GoalRef[];
		canEdit?: boolean;
		onerror?: (message: string) => void;
	} = $props();

	let editing = $state(false);
	let busy = $state(false);
	const goal = $derived(item.goal ?? null);
	const queued = $derived(!!goal && item.listStatus === 'holding');
	// The current goal stays in the picker even when the viewer could not pick it afresh.
	const options = $derived(goal && !choices.some((g) => g.id === goal.id) ? [goal, ...choices] : choices);

	async function save(body: Parameters<typeof setItemGoalFields>[1]) {
		if (busy) return;
		busy = true;
		const res = await setItemGoalFields(item.id, body);
		busy = false;
		if (!res.ok) onerror?.(res.error);
		else editing = false;
		await invalidateAll();
	}
</script>

{#if goal || (canEdit && options.length)}
	<div class="tron-text-secondary space-y-1 text-sm" data-item-goal>
		<p class="flex flex-wrap items-center gap-x-2 gap-y-1">
			<span class="font-semibold">Goal</span>
			{#if goal}
				<a class="min-w-0 break-words underline hover:text-[var(--color-tron-cyan)]" href="/list/goals/{encodeURIComponent(goal.id)}">{goalLabel(goal)}</a>
			{:else}
				<span class="tron-text-muted">No Goal</span>
			{/if}
			{#if canEdit && !editing}<button type="button" class="{btn} min-h-9 px-2 text-xs" onclick={() => (editing = true)} data-action="change-goal">Change</button>{/if}
		</p>
		{#if canEdit && editing}
			<div class="flex flex-wrap gap-2">
				<select class="{field} min-w-0 flex-1 basis-48" aria-label="Goal" disabled={busy} value={goal?.id ?? ''} onchange={(e) => save({ goalId: e.currentTarget.value || null })} data-goal-select>
					<option value="">No Goal</option>
					{#each options as g (g.id)}
						<option value={g.id}>{goalLabel(g)}</option>
					{/each}
				</select>
				<button type="button" class={btn} onclick={() => (editing = false)}>Cancel</button>
			</div>
		{/if}
		{#if queued}
			<p class="flex flex-wrap items-center gap-x-2 gap-y-1" data-planned-for>
				<span class="font-semibold">Planned For</span>
				{#if canEdit}
					<select class="{field} min-h-9 w-auto min-w-0 flex-1 basis-40 text-sm" aria-label="Planned For" disabled={busy} value={item.plannedFor?._id ?? ''} onchange={(e) => save({ plannedFor: e.currentTarget.value || null })}>
						<option value="">{goal?.ownerDoesWork ? 'Goal Owner' : 'No One'}</option>
						{#each people as p (p._id)}
							<option value={p._id}>{personName(p)}</option>
						{/each}
					</select>
				{:else}
					<span>{item.plannedFor ? nameOf(item.plannedFor, people) : goal?.ownerDoesWork ? 'Goal Owner' : 'Needs A Person'}</span>
				{/if}
			</p>
		{/if}
	</div>
{/if}

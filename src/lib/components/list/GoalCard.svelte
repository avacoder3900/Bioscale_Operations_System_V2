<script lang="ts">
	// One goal on the goals screen (hub PRD 24 R4, R5): what it is, how its tasks stand, and the management controls.
	import { HORIZONS, HORIZON_LABEL, type GoalView, type Horizon } from '$lib/shared/goals';
	import GoalForm from './GoalForm.svelte';
	import { btn, chip, personName, type Person } from './list-client';
	import { movedIds, nameOf, patchGoal, reorderGoals, NEEDS_PERSON_STYLE, type GoalFormProblem, type GoalFormValues } from './goals-client';

	let {
		goal,
		people = [],
		isManager = false,
		sectionIds = [],
		onchanged
	}: {
		goal: GoalView;
		people?: Person[];
		isManager?: boolean;
		/** The ids of the open goals at this goal's distance, in rank order; set to allow Move Up and Move Down. */
		sectionIds?: string[];
		onchanged?: () => void | Promise<void>;
	} = $props();

	let editing = $state(false);
	let expanded = $state(false);
	let busy = $state(false);
	let message = $state<string | null>(null);
	const open = $derived(goal.status === 'open');
	const manage = $derived(isManager && open);
	const at = $derived(sectionIds.indexOf(goal.id));
	const href = $derived(`/list/goals/${encodeURIComponent(goal.id)}`);
	const counts = $derived([
		{ label: 'Queued', n: goal.counts.queued },
		{ label: 'On Lists', n: goal.counts.onLists },
		{ label: 'Doing', n: goal.counts.doing },
		{ label: 'Waiting', n: goal.counts.waiting },
		{ label: 'Done', n: goal.counts.done }
	]);
	const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');

	async function run(call: () => Promise<{ ok: true } | { ok: false; error: string }>) {
		if (busy) return;
		busy = true;
		message = null;
		const res = await call();
		busy = false;
		if (!res.ok) message = res.error;
		await onchanged?.();
	}
	const move = (dir: -1 | 1) => {
		const ids = movedIds(sectionIds, goal.id, dir);
		if (ids) run(() => reorderGoals(goal.horizon, ids));
	};
	function moveTo(e: Event) {
		const el = e.currentTarget as HTMLSelectElement;
		const to = el.value as Horizon | '';
		el.value = '';
		if (to && to !== goal.horizon) run(() => patchGoal(goal.id, { horizon: to }));
	}
	async function saveEdit(v: GoalFormValues): Promise<GoalFormProblem> {
		const res = await patchGoal(goal.id, {
			title: v.title,
			...(v.output !== (goal.output ?? '') ? { output: v.output, ...(v.reason ? { outputReason: v.reason } : {}) } : {}),
			...(v.ownerId && v.ownerId !== goal.owner?._id ? { ownerId: v.ownerId } : {})
		});
		if (!res.ok) return { error: res.error, code: res.code };
		editing = false;
		await onchanged?.();
		return null;
	}
</script>

<article class="space-y-2 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-3 {busy ? 'opacity-60' : ''}" data-goal-id={goal.id} data-goal-number={goal.number}>
	<div class="flex items-start gap-2">
		<div class="min-w-0 flex-1 space-y-1">
			<p class="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
				{#if goal.number}<span class="tron-text-muted shrink-0 font-mono text-xs">{goal.number}</span>{/if}
				<a class="tron-text-primary min-w-0 break-words text-base font-semibold leading-snug hover:text-[var(--color-tron-cyan)]" {href} data-goal-title>{goal.title}</a>
			</p>
			<p class="tron-text-secondary flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
				<span data-goal-owner>{goal.owner ? nameOf(goal.owner, people) : 'No Owner'}</span>
				{#if goal.cycle > 1}<span class="tron-text-muted text-xs">Cycle {goal.cycle}</span>{/if}
				{#if goal.needsCheck}<a {href} class={chip} style="background: rgba(245, 158, 11, 0.2); color: #f59e0b;" data-chip="needs-check">Needs Check</a>{/if}
				{#if goal.unassigned}<a {href} class={chip} style={NEEDS_PERSON_STYLE} data-chip="needs-person">Needs A Person {goal.unassigned}</a>{/if}
				{#if goal.flagged}<span class={chip} style="background: color-mix(in srgb, var(--color-tron-red) 20%, transparent); color: var(--color-tron-red);" data-chip="flagged">Flagged</span>{/if}
				{#if !open}<span class="{chip} tron-text-secondary bg-[var(--color-tron-bg-tertiary)]">{goal.status === 'closed' ? 'Closed' : 'Dropped'}{goal.closedAt ? ` ${day(goal.closedAt)}` : ''}</span>{/if}
			</p>
		</div>
		{#if manage && sectionIds.length > 1}
			<div class="flex shrink-0 flex-col gap-1">
				<button type="button" class="{btn} min-h-9 w-11 px-0" disabled={busy || at <= 0} onclick={() => move(-1)} aria-label="Move Up">▲</button>
				<button type="button" class="{btn} min-h-9 w-11 px-0" disabled={busy || at < 0 || at >= sectionIds.length - 1} onclick={() => move(1)} aria-label="Move Down">▼</button>
			</div>
		{/if}
	</div>

	{#if goal.output}
		<button type="button" class="block w-full text-left" aria-expanded={expanded} onclick={() => (expanded = !expanded)} data-goal-output>
			<span class="tron-text-secondary block whitespace-pre-wrap break-words text-sm {expanded ? '' : 'line-clamp-2'}">{goal.output}</span>
		</button>
	{:else if open}
		<p class="tron-text-muted text-sm">No Output Yet</p>
	{/if}
	{#if !open && goal.closeNote}<p class="tron-text-muted break-words text-sm">{goal.closeNote}</p>{/if}

	<div class="flex flex-wrap items-center gap-1.5" data-goal-counts>
		{#each counts as c (c.label)}
			<span class="{chip} bg-[var(--color-tron-bg-tertiary)] {c.n ? 'tron-text-secondary' : 'tron-text-muted'}">{c.label} {c.n}</span>
		{/each}
		{#if goal.plan}
			<a class="min-w-0 truncate text-xs text-[var(--color-tron-cyan)] hover:underline" href="/list/plans/{encodeURIComponent(goal.plan.id)}" data-goal-plan>{goal.plan.title}</a>
		{/if}
	</div>

	{#if message}<p class="break-words text-sm" style="color: var(--color-tron-red);" role="alert" data-goal-error>{message}</p>{/if}

	{#if manage}
		{#if editing}
			<div class="border-t border-[var(--color-tron-border)] pt-2">
				<GoalForm {people} initial={{ title: goal.title, output: goal.output ?? '', ownerId: goal.owner?._id ?? '' }} showHorizon={false} reasonForOutput={goal.horizon === 'now'} onsubmit={saveEdit} oncancel={() => (editing = false)} />
			</div>
		{:else}
			<div class="flex flex-wrap items-center gap-2">
				<select class="{btn} bg-transparent" aria-label="Move To" disabled={busy} onchange={moveTo} data-goal-move>
					<option value="">Move To</option>
					{#each HORIZONS.filter((h) => h !== goal.horizon) as h (h)}
						<option value={h}>{HORIZON_LABEL[h]}</option>
					{/each}
				</select>
				<button type="button" class={btn} disabled={busy} onclick={() => { message = null; editing = true; }}>Edit</button>
				{#if goal.flagged}
					<button type="button" class={btn} disabled={busy} onclick={() => run(() => patchGoal(goal.id, { laterReviewed: true }))}>Keep</button>
				{/if}
			</div>
		{/if}
	{/if}
</article>

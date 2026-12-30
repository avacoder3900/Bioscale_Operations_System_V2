<script lang="ts">
	// Goals (hub PRD 24 §3): the open goals at each distance, each person's load against the soft caps,
	// and the management controls. Writes go through /api/list/goals.
	import { goto, invalidateAll } from '$app/navigation';
	import { HORIZONS, HORIZON_LABEL, type GoalView } from '$lib/shared/goals';
	import ListBanner from '$lib/components/list/ListBanner.svelte';
	import GoalCard from '$lib/components/list/GoalCard.svelte';
	import GoalForm from '$lib/components/list/GoalForm.svelte';
	import LoadLine from '$lib/components/list/LoadLine.svelte';
	import NowPlanPanel from '$lib/components/list/NowPlanPanel.svelte';
	import { btn, btnPrimary, field, personName, type Person } from '$lib/components/list/list-client';
	import { attachTasks, createGoal, saveGoalCaps, DEFAULT_GOAL_COUNT_ADVICE, WARN_STYLE, type GoalCaps, type GoalFormProblem, type GoalFormValues, type LooseCounts, type PersonLoad } from '$lib/components/list/goals-client';

	let { data } = $props();
	const goals = $derived(data.goals as GoalView[]);
	const closed = $derived((data.closed as GoalView[] | null) ?? null);
	const people = $derived(data.people as Person[]);
	const caps = $derived(data.caps as GoalCaps);
	const loads = $derived(data.loads as PersonLoad[]);
	const loose = $derived(data.loose as LooseCounts);
	const isManager = $derived(data.isManager as boolean);

	let error = $state<string | null>(null);
	type Panel = null | 'new' | 'caps' | 'fill';
	/** From the morning review's link: New Goal filled in, and the tasks to put under it once it exists. */
	type Prefill = { title: string; output: string; tasks: { id: string; trackingNumber: string | null; title: string }[] };
	const prefill = $derived((data.prefill as Prefill | null) ?? null);
	// svelte-ignore state_referenced_locally
	let panel = $state<Panel>(data.isManager && data.prefill ? 'new' : null);
	let capsEdit = $state({ now: 6, activeGoals: 3, laterFlagDays: 60, goalCountAdvice: DEFAULT_GOAL_COUNT_ADVICE });
	let capsBusy = $state(false);

	const at = (h: string) => goals.filter((g) => g.horizon === h);
	// PRD 22 R22: advice only. Open goals in Now plus Next above the advised count show in the warning colour.
	const advice = $derived(caps.goalCountAdvice ?? DEFAULT_GOAL_COUNT_ADVICE);
	const nearCount = $derived(goals.filter((g) => g.horizon === 'now' || g.horizon === 'next').length);
	const tooMany = $derived(nearCount > advice);
	const heading = 'tron-text-secondary flex items-baseline gap-2 text-sm font-bold uppercase tracking-wide';
	const looseLinks = $derived([
		{ label: 'Next', n: loose.next, href: '/list/holding?tab=next' },
		{ label: 'Later', n: loose.later, href: '/list/holding?tab=later' },
		{ label: 'Flagged', n: loose.flagged, href: '/list/holding?tab=flagged' }
	]);

	function open(p: Panel) {
		if (p === 'caps') capsEdit = { ...caps, goalCountAdvice: advice };
		panel = panel === p ? null : p;
	}
	async function addGoal(v: GoalFormValues): Promise<GoalFormProblem> {
		const res = await createGoal({ title: v.title, horizon: v.horizon, ...(v.output ? { output: v.output } : {}), ...(v.ownerId ? { ownerId: v.ownerId } : {}) });
		if (!res.ok) return { error: res.error, code: res.code };
		panel = null;
		if (prefill) {
			const ids = prefill.tasks.map((t) => t.id);
			const attached = ids.length ? await attachTasks(res.data.goal.id, ids) : null;
			if (attached && !attached.ok) error = attached.error;
			// Leave the filled-in address behind: the goal page when all went well, else the goals screen with the message.
			await goto(attached && !attached.ok ? '/list/goals' : `/list/goals/${encodeURIComponent(res.data.goal.id)}`, { replaceState: true, invalidateAll: true });
			return null;
		}
		await invalidateAll();
		return null;
	}
	async function saveCaps(e: SubmitEvent) {
		e.preventDefault();
		if (capsBusy) return;
		capsBusy = true;
		const res = await saveGoalCaps( { now: Number(capsEdit.now), activeGoals: Number(capsEdit.activeGoals), laterFlagDays: Number(capsEdit.laterFlagDays), goalCountAdvice: Number(capsEdit.goalCountAdvice) });
		capsBusy = false;
		if (!res.ok) {
			error = res.error;
			return;
		}
		panel = null;
		await invalidateAll();
	}
</script>

<ListBanner bind:message={error} />

<header class="flex flex-wrap items-center justify-between gap-2">
	<h2 class="tron-text-primary text-2xl font-bold">Goals</h2>
	{#if isManager}
		<div class="flex flex-wrap gap-2">
			<button type="button" class={btnPrimary} aria-expanded={panel === 'new'} onclick={() => open('new')} data-action="new-goal">New Goal</button>
			<button type="button" class={btn} aria-expanded={panel === 'fill'} onclick={() => open('fill')} data-action="fill-now">Fill Now Lists</button>
			<button type="button" class={btn} aria-expanded={panel === 'caps'} onclick={() => open('caps')} data-action="caps">Caps</button>
		</div>
	{/if}
</header>

{#if loads.length}
	<ul class="flex flex-wrap gap-2" data-load-strip>
		{#each loads as l (l.user._id)}
			<li class="min-w-0 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] px-3 py-2 text-sm">
				<a class="tron-text-primary block truncate font-semibold hover:text-[var(--color-tron-cyan)]" href={l.user._id === data.me.id ? '/list' : `/list/person/${l.user._id}`}>{personName(l.user)}</a>
				<span class="tron-text-secondary text-xs"><LoadLine now={l.now} goals={l.goals} owns={l.owns ?? 0} {caps} /></span>
			</li>
		{/each}
	</ul>
{/if}

{#if isManager && panel === 'new'}
	<section class="rounded-lg border border-[var(--color-tron-cyan)] bg-[var(--color-tron-bg-secondary)] p-3" data-panel="new-goal">
		<h3 class="tron-text-primary mb-2 text-base font-bold">New Goal</h3>
		<GoalForm {people} initial={{ ownerId: data.me.id, ...(prefill ? { title: prefill.title, output: prefill.output } : {}) }} submitLabel="Add Goal" onsubmit={addGoal} oncancel={() => (panel = null)} />
		{#if prefill?.tasks.length}
			<div class="mt-2" data-prefill-tasks>
				<h4 class="tron-text-secondary text-xs font-bold uppercase tracking-wide">Tasks To Attach <span class="tron-text-muted font-medium">{prefill.tasks.length}</span></h4>
				<ul>
					{#each prefill.tasks as t (t.id)}
						<li class="tron-text-secondary break-words py-0.5 text-sm">{#if t.trackingNumber}<span class="tron-text-muted mr-1 font-mono text-xs">{t.trackingNumber}</span>{/if}{t.title}</li>
					{/each}
				</ul>
			</div>
		{/if}
	</section>
{:else if isManager && panel === 'caps'}
	<form class="space-y-2 rounded-lg border border-[var(--color-tron-cyan)] bg-[var(--color-tron-bg-secondary)] p-3" onsubmit={saveCaps} data-panel="caps">
		<h3 class="tron-text-primary text-base font-bold">Caps</h3>
		<div class="grid grid-cols-2 gap-2 sm:grid-cols-4">
			<label class="tron-text-muted block text-xs">Now Tasks
				<input class={field} type="number" min="1" max="30" step="1" inputmode="numeric" bind:value={capsEdit.now} data-cap="now" />
			</label>
			<label class="tron-text-muted block text-xs">Active Goals
				<input class={field} type="number" min="1" max="20" step="1" inputmode="numeric" bind:value={capsEdit.activeGoals} data-cap="activeGoals" />
			</label>
			<label class="tron-text-muted block text-xs">Flag Later (days)
				<input class={field} type="number" min="1" max="3650" step="1" inputmode="numeric" bind:value={capsEdit.laterFlagDays} data-cap="laterFlagDays" />
			</label>
			<label class="tron-text-muted block text-xs">Goals In Now And Next
				<input class={field} type="number" min="1" max="200" step="1" inputmode="numeric" bind:value={capsEdit.goalCountAdvice} data-cap="goalCountAdvice" />
			</label>
		</div>
		<div class="flex flex-wrap gap-2">
			<button type="submit" class={btnPrimary} disabled={capsBusy}>Save</button>
			<button type="button" class={btn} onclick={() => (panel = null)}>Cancel</button>
		</div>
	</form>
{:else if isManager && panel === 'fill'}
	<NowPlanPanel {people} onapplied={invalidateAll} onclose={() => (panel = null)} />
{/if}

{#each HORIZONS as h (h)}
	{@const list = at(h)}
	<section class="space-y-2" data-horizon={h}>
		<h3 class={heading}>
			{HORIZON_LABEL[h]}
			<span class="text-xs font-medium {tooMany && h !== 'later' ? '' : 'tron-text-muted'}" style={tooMany && h !== 'later' ? WARN_STYLE : ''} data-goal-count={h}>{list.length}</span>
			{#if h === 'now' && tooMany}<span class="text-xs font-medium normal-case tracking-normal" style={WARN_STYLE} data-goal-advice>{nearCount} In Now And Next · Advised {advice}</span>{/if}
		</h3>
		{#if list.length}
			{#each list as goal (goal.id)}
				<GoalCard {goal} {people} {isManager} sectionIds={list.map((g) => g.id)} onchanged={invalidateAll} />
			{/each}
		{:else}
			<p class="tron-text-muted text-sm">No goals here.</p>
		{/if}
	</section>
{/each}

<section class="space-y-2" data-loose-work>
	<h3 class={heading}>Loose Work</h3>
	<div class="grid grid-cols-3 gap-2">
		{#each looseLinks as l (l.label)}
			<a class="rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-3 hover:border-[var(--color-tron-cyan)]" href={l.href} data-loose={l.label.toLowerCase()}>
				<p class="tron-text-primary text-xl font-bold">{l.n}</p>
				<p class="tron-text-secondary text-sm">{l.label}</p>
			</a>
		{/each}
	</div>
</section>

<section class="space-y-2" data-closed-goals>
	{#if closed}
		<h3 class={heading}>
			Closed
			<span class="tron-text-muted text-xs font-medium">{closed.length}</span>
			<a class="ml-auto text-xs font-medium normal-case tracking-normal underline hover:text-[var(--color-tron-cyan)]" href="/list/goals">Hide</a>
		</h3>
		{#each closed as goal (goal.id)}
			<GoalCard {goal} {people} />
		{:else}
			<p class="tron-text-muted text-sm">No closed goals.</p>
		{/each}
	{:else}
		<a class="tron-text-secondary text-sm underline hover:text-[var(--color-tron-cyan)]" href="/list/goals?closed=1" data-closed-link>Closed</a>
	{/if}
</section>

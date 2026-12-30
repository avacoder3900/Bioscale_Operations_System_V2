<script lang="ts">
	// "Fill Now Lists" (hub PRD 24 R8): tonight's plan as a list of pulls, what it left out and why, and Apply.
	import { onMount } from 'svelte';
	import { btn, btnPrimary, personName, type Person } from './list-client';
	import { applyNowPlan, getNowPlan, labelsFor, type NowPlanView, type TaskLabel } from './goals-client';

	let {
		people = [],
		labels = {},
		onapplied,
		onclose
	}: {
		people?: Person[];
		/** Number and title for task ids the plan names, when the page already has them. */
		labels?: Record<string, TaskLabel>;
		onapplied?: () => void | Promise<void>;
		onclose?: () => void;
	} = $props();

	let plan = $state<NowPlanView | null>(null);
	let known = $state<Record<string, TaskLabel>>({});
	let loading = $state(true);
	let busy = $state(false);
	let error = $state<string | null>(null);
	let result = $state<string | null>(null);

	const label = (id: string) => {
		const t = known[id] ?? labels[id];
		return t ? (t.trackingNumber ?? t.title) : id;
	};
	const title = (id: string) => {
		const t = known[id] ?? labels[id];
		return t?.trackingNumber ? t.title : '';
	};
	const who = (userId: string, username: string) => {
		const p = people.find((x) => x._id === userId);
		return p ? personName(p) : username;
	};

	async function load() {
		loading = true;
		error = null;
		const res = await getNowPlan();
		loading = false;
		if (!res.ok) {
			error = res.error;
			return;
		}
		const p = res.data.plan;
		plan = { ...p, skipped: p.skipped ?? [] };
		for (const k of [...(plan.skipped ?? []), ...(plan.unassigned ?? [])]) if (k.title) known[k.taskId] = { trackingNumber: k.trackingNumber ?? null, title: k.title };
		known = { ...known, ...(await labelsFor(plan.pulls)) };
	}
	onMount(load);

	async function apply() {
		if (busy || !plan?.pulls.length) return;
		busy = true;
		error = null;
		const n = plan.pulls.length;
		const res = await applyNowPlan();
		busy = false;
		if (!res.ok) {
			error = res.error;
			return;
		}
		const placed = res.data.applied?.length ?? n;
		const failed = res.data.failed?.length ?? 0;
		result = `Placed ${placed} ${placed === 1 ? 'task' : 'tasks'}${failed ? `, ${failed} could not be placed` : ''}.`;
		await onapplied?.();
		await load();
	}
</script>

<section class="space-y-2 rounded-lg border border-[var(--color-tron-cyan)] bg-[var(--color-tron-bg-secondary)] p-3" data-now-plan>
	<div class="flex flex-wrap items-center justify-between gap-2">
		<h3 class="tron-text-primary text-base font-bold">Fill Now Lists</h3>
		{#if plan}<span class="tron-text-muted text-xs">{plan.day}</span>{/if}
	</div>
	{#if result}<p class="tron-text-secondary text-sm" role="status" data-now-result>{result}</p>{/if}
	{#if error}<p class="break-words text-sm" style="color: var(--color-tron-red);" role="alert">{error}</p>{/if}
	{#if loading}
		<p class="tron-text-muted text-sm" role="status">Loading…</p>
	{:else if plan}
		{#if plan.pulls.length}
			<ul class="divide-y divide-[var(--color-tron-border)]" data-now-pulls>
				{#each plan.pulls as p (p.taskId)}
					<li class="py-1.5 text-sm">
						<p class="tron-text-primary break-words">
							<a class="font-mono text-xs hover:underline" href="/list/item/{encodeURIComponent(p.taskId)}">{label(p.taskId)}</a>
							→ <span class="font-semibold">{who(p.userId, p.username)}</span>
							{#if title(p.taskId)}<span class="tron-text-secondary">· {title(p.taskId)}</span>{/if}
						</p>
						<p class="tron-text-muted break-words text-xs">{p.reason}</p>
					</li>
				{/each}
			</ul>
		{:else if !result}
			<p class="tron-text-muted text-sm">Nothing to place.</p>
		{/if}
		{#if plan.skipped?.length}
			<div data-now-skipped>
				<h4 class="tron-text-secondary text-xs font-bold uppercase tracking-wide">Skipped</h4>
				<ul>
					{#each plan.skipped as s (s.taskId)}
						<li class="tron-text-muted break-words py-0.5 text-xs">
							<a class="font-mono hover:underline" href="/list/item/{encodeURIComponent(s.taskId)}">{label(s.taskId)}</a> · {s.reason}
						</li>
					{/each}
				</ul>
			</div>
		{/if}
		{#if plan.unassigned?.length}
			<div data-now-unassigned>
				<h4 class="text-xs font-bold uppercase tracking-wide" style="color: #f59e0b;">Needs A Person <span class="font-medium">{plan.unassigned.length}</span></h4>
				<ul>
					{#each plan.unassigned as u (u.taskId)}
						<li class="tron-text-muted break-words py-0.5 text-xs">
							<a class="font-mono hover:underline" href="/list/item/{encodeURIComponent(u.taskId)}">{label(u.taskId)}</a>{title(u.taskId) ? ` · ${title(u.taskId)}` : ''}
							· <a class="underline hover:text-[var(--color-tron-cyan)]" href="/list/goals/{encodeURIComponent(u.goalId)}">Goal</a>
						</li>
					{/each}
				</ul>
			</div>
		{/if}
		{#if plan.room?.length}
			<p class="tron-text-secondary break-words text-xs" data-now-room>
				Has Room: {plan.room.map((r) => `${r.userId ? who(r.userId, r.username) : r.username} ${r.open} Of ${r.cap}`).join(' · ')}
			</p>
		{/if}
		{#if plan.overCap.length}
			<p class="break-words text-xs" style="color: #f59e0b;" data-now-overcap>
				Over Cap: {plan.overCap.map((o) => `${o.username} ${o.open} Of ${o.cap}`).join(' · ')}
			</p>
		{/if}
	{/if}
	<div class="flex flex-wrap gap-2">
		<button type="button" class={btnPrimary} disabled={busy || loading || !plan?.pulls.length} onclick={apply} data-now-apply>{busy ? 'Applying…' : 'Apply'}</button>
		{#if onclose}<button type="button" class={btn} onclick={onclose}>Close</button>{/if}
	</div>
</section>

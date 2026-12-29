<script lang="ts">
	// Plan detail. A draft opens in the editor (hub PRD 14 C3); a final plan shows its text exactly as filed (read-only).
	import PlanEditor from './PlanEditor.svelte';
	import { LIST_STATUS_META, type ListStatus } from '$lib/shared/list-status';
	import { chip } from '$lib/components/list/list-client';

	let { data } = $props();
	type Row = { id: string; trackingNumber: string | null; title: string; listStatus: ListStatus; assignee: string | null; milestone: boolean; tags: string[]; archived: boolean };
	const spawned = $derived(data.spawned as Row[]);
	const fmt = (d: string) => new Date(d).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
	const done = $derived(spawned.filter((t) => t.listStatus === 'done').length);
	const card = 'rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)]';
</script>

<svelte:head><title>{data.plan.title}</title></svelte:head>

{#if data.draft}
	{#key data.draft.id}
		<PlanEditor draft={data.draft} people={data.people} canWrite={data.canWrite} waitingDays={data.waitingDays} meeting={data.meeting} />
	{/key}
{:else}
<header class="space-y-1">
	<a href="/list/plans" class="tron-text-muted text-sm underline">Plans</a>
	<h2 class="tron-text-primary flex flex-wrap items-center gap-2 break-words text-2xl font-bold">
		{data.plan.title}
		{#if data.plan.version}<span class="{chip} tron-text-muted bg-[var(--color-tron-bg-tertiary)]">{data.plan.version}</span>{/if}
	</h2>
	<p class="tron-text-secondary text-sm">
		{#if data.plan.finalizedAt}
			Finalized {fmt(data.plan.finalizedAt)} by {data.plan.finalizedBy?.username ?? data.plan.authoredBy} · {done}/{spawned.length} Items Done
		{:else}
			Filed {fmt(data.plan.createdAt)} by {data.plan.authoredBy}{data.plan.filedVia ? ` via ${data.plan.filedVia}` : ''} · {done}/{spawned.length} Items Done
		{/if}
	</p>
	{#if data.meeting}
		<p class="tron-text-secondary text-sm">From <a class="underline" href="/list/voice/meeting/{data.meeting.id}">{data.meeting.title}</a></p>
	{/if}
	{#if data.predecessor}
		<p class="tron-text-secondary text-sm">Supersedes <a class="underline" href="/list/plans/{data.predecessor._id}">{data.predecessor.title} {data.predecessor.version ?? ''}</a></p>
	{/if}
	{#if data.successor}
		<p class="text-sm" style="color: #f59e0b;">Superseded by <a class="underline" href="/list/plans/{data.successor._id}">{data.successor.title} {data.successor.version ?? ''}</a></p>
	{/if}
	{#if data.plan.context}<p class="tron-text-muted break-words text-sm">{data.plan.context}</p>{/if}
</header>

{#if spawned.length}
	<section class={card}>
		<h3 class="tron-text-secondary border-b border-[var(--color-tron-border)] px-3 py-2 text-sm font-bold uppercase tracking-wide">Items</h3>
		<ul class="divide-y divide-[var(--color-tron-border)]">
			{#each spawned as t (t.id)}
				<li>
					<a href="/list/item/{t.id}" class="flex min-h-11 flex-wrap items-center gap-1.5 px-3 py-2 text-sm hover:bg-[var(--color-tron-bg-tertiary)]">
						<span class="tron-text-primary min-w-0 flex-1 basis-48 break-words">
							{#if t.trackingNumber}<span class="tron-text-muted text-xs">{t.trackingNumber}</span>{/if}
							{t.title}
						</span>
						{#if t.milestone}<span class="{chip} border border-[var(--color-tron-cyan)] text-[var(--color-tron-cyan)]">Milestone</span>{/if}
						{#if t.assignee}<span class="tron-text-secondary text-xs">{t.assignee}</span>{/if}
						{#if t.archived}<span class="{chip} tron-text-muted bg-[var(--color-tron-bg-tertiary)]">Archived</span>{/if}
						<span class={chip} style="background: {LIST_STATUS_META[t.listStatus].color}22; color: {LIST_STATUS_META[t.listStatus].color};">{LIST_STATUS_META[t.listStatus].label}</span>
					</a>
				</li>
			{/each}
		</ul>
	</section>
{/if}

<section class="{card} p-3">
	<pre class="tron-text-primary max-w-full overflow-x-auto whitespace-pre-wrap break-words text-xs leading-relaxed" style="font-family: ui-monospace, monospace;">{data.plan.content}</pre>
</section>
{/if}

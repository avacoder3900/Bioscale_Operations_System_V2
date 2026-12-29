<script lang="ts">
	// Plan index. Drafts (from a meeting, or started here) are edited and finalized on their own page;
	// plans filed through the kanban_file_plan tool are read-only.
	import { goto } from '$app/navigation';
	import { chip } from '$lib/components/list/list-client';

	let { data } = $props();
	let title = $state('');
	let busy = $state(false);
	let error = $state<string | null>(null);

	async function startDraft() {
		if (!title.trim() || busy) return;
		busy = true;
		error = null;
		try {
			const res = await fetch('/api/list/plans', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title }) });
			const out = await res.json().catch(() => ({}));
			if (!res.ok) throw new Error(out?.error ?? `Request failed (${res.status})`);
			await goto(`/list/plans/${out.plan.id}`);
		} catch (e: any) {
			error = e?.message ?? 'Something went wrong';
		} finally {
			busy = false;
		}
	}
	const fmt = (d: string) => new Date(d).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
</script>

<header class="flex flex-wrap items-baseline justify-between gap-2">
	<h2 class="tron-text-primary text-2xl font-bold">Plans</h2>
	<p class="tron-text-secondary text-sm">{data.plans.length} {data.plans.length === 1 ? 'Plan' : 'Plans'}</p>
</header>

{#if data.canWrite}
	<form class="flex flex-wrap gap-2" onsubmit={(e) => { e.preventDefault(); startDraft(); }}>
		<input
			class="min-w-0 flex-1 basis-48 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-primary)] px-3 py-2 text-sm text-[var(--color-tron-text-primary)]"
			placeholder="Plan Title"
			aria-label="Plan Title"
			maxlength="160"
			bind:value={title}
		/>
		<button
			type="submit"
			class="rounded-lg border border-[var(--color-tron-border)] px-3 py-1.5 text-sm font-medium text-[var(--color-tron-text-secondary)] hover:border-[var(--color-tron-cyan)] hover:text-[var(--color-tron-cyan)] disabled:opacity-40"
			disabled={busy || !title.trim()}>{busy ? 'Starting…' : 'Start A Draft Plan'}</button
		>
	</form>
	{#if error}<p class="text-sm" style="color: var(--color-tron-red);" role="alert">{error}</p>{/if}
{/if}

{#if data.plans.length === 0}
	<p class="tron-text-muted py-8 text-center text-sm">No plans filed yet.</p>
{:else}
	<div class="space-y-2">
		{#each data.plans as p (p._id)}
			<a
				href="/list/plans/{p._id}"
				class="block rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-3 hover:border-[var(--color-tron-cyan)]"
			>
				<div class="flex flex-wrap items-center gap-1.5">
					<span class="tron-text-primary min-w-0 break-words text-base font-bold">{p.title}</span>
					{#if p.version}<span class="{chip} tron-text-muted bg-[var(--color-tron-bg-tertiary)]">{p.version}</span>{/if}
					{#if p.status === 'draft'}
						<span class={chip} style="background: rgba(245,158,11,0.15); color: #f59e0b;">Draft</span>
					{:else if p.status === 'superseded'}
						<span class="{chip} tron-text-muted bg-[var(--color-tron-bg-tertiary)]">Superseded</span>
					{:else}
						<span class={chip} style="background: rgba(52,211,153,0.15); color: #34d399;">Active</span>
					{/if}
				</div>
				{#if p.context}<p class="tron-text-muted mt-1 break-words text-sm">{p.context}</p>{/if}
				<p class="tron-text-secondary mt-1 flex flex-wrap gap-x-3 text-xs">
					{#if p.status === 'draft'}
						<span>{p.stepCount} {p.stepCount === 1 ? 'Step' : 'Steps'}</span>
						<span>Waiting {p.waitingDays} {p.waitingDays === 1 ? 'Day' : 'Days'}{p.reviewerName ? ` For ${p.reviewerName}` : ''}</span>
					{:else}
						<span>{p.itemsDone}/{p.itemsTotal} Items Done</span>
					{/if}
					<span>{p.authoredBy}</span>
					<span>{fmt(p.createdAt)}</span>
				</p>
			</a>
		{/each}
	</div>
{/if}

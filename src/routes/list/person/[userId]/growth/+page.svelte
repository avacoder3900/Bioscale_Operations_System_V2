<script lang="ts">
	import { enhance } from '$app/forms';
	import { LIST_STATUS_META, type ListStatus } from '$lib/shared/list-status';

	let { data, form } = $props();

	const btn = 'inline-flex min-h-11 items-center rounded border border-[var(--color-tron-border)] px-3 text-sm font-semibold text-[var(--color-tron-text-secondary)] hover:text-[var(--color-tron-cyan)]';
	const btnPrimary = 'inline-flex min-h-11 items-center rounded bg-[var(--color-tron-cyan)] px-4 text-sm font-semibold text-black disabled:opacity-50';
	const field = 'w-full rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] px-3 py-2 text-sm text-[var(--color-tron-text-primary)]';
	const card = 'space-y-3 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-tertiary)] p-4';
	const labelCls = 'tron-text-muted block text-xs font-semibold';

	const FIELDS = [
		{ key: 'strengths', label: 'Strengths' },
		{ key: 'weaknesses', label: 'Weaknesses' },
		{ key: 'growth', label: 'Want To Grow In' }
	] as const;
	const name = $derived(data.person.displayName ?? data.person.username);
	const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');
	const statusLabel = (s: string) => LIST_STATUS_META[s as ListStatus]?.label ?? s;
	const earlier = $derived(data.goals.revisions.slice(1));
</script>

<svelte:head><title>Growth</title></svelte:head>

<div class="space-y-5">
	<div class="flex flex-wrap items-center justify-between gap-3">
		<h2 class="tron-text-primary text-2xl font-bold">{data.canEdit ? 'My Growth' : `${name}'s Growth`}</h2>
		<div class="flex flex-wrap gap-2">
			{#if data.isManager}<a class={btn} href="/list/growth">Everyone</a>{/if}
			<a class={btn} href={data.canEdit ? '/list' : `/list/person/${data.person._id}`}>{data.canEdit ? 'My List' : 'Their List'}</a>
		</div>
	</div>

	{#if form?.error}
		<p class="rounded border border-red-500/50 bg-red-500/10 px-3 py-2 text-sm text-red-300" role="alert">{form.error}</p>
	{:else if form?.message}
		<p class="rounded border border-green-500/50 bg-green-500/10 px-3 py-2 text-sm text-green-300" role="status">{form.message}</p>
	{/if}

	<section class={card}>
		{#if data.canEdit}
			<form method="POST" action="?/save" use:enhance={() => async ({ update }) => update({ reset: false })} class="space-y-3">
				{#each FIELDS as f (f.key)}
					<label class="block">
						<span class={labelCls}>{f.label}</span>
						<textarea name={f.key} class={field} rows="4" maxlength="4000">{data.goals[f.key]}</textarea>
					</label>
				{/each}
				<div class="flex flex-wrap items-center gap-3">
					<button type="submit" class={btnPrimary}>Save</button>
					{#if data.goals.updatedAt}<span class="tron-text-muted text-xs">Last saved {day(data.goals.updatedAt)}</span>{/if}
				</div>
			</form>
		{:else}
			{#each FIELDS as f (f.key)}
				<div>
					<h3 class={labelCls}>{f.label}</h3>
					<p class="tron-text-primary whitespace-pre-wrap break-words text-sm">{data.goals[f.key] || '—'}</p>
				</div>
			{/each}
			<p class="tron-text-muted text-xs">{data.goals.updatedAt ? `Last saved ${day(data.goals.updatedAt)}` : 'Nothing written yet.'}</p>
		{/if}
	</section>

	<section class={card}>
		<h3 class="tron-text-primary text-lg font-semibold">Practice Sprints</h3>
		{#if data.sprints.length}
			<ul class="space-y-2">
				{#each data.sprints as s (s.id)}
					<li class="flex flex-wrap items-baseline justify-between gap-2 text-sm">
						<a class="tron-text-primary break-words hover:underline" href={`/list/item/${s.id}`}>{s.title}</a>
						<span class="tron-text-muted text-xs">{s.estimateDays != null ? `${s.estimateDays} d · ` : ''}{statusLabel(s.listStatus)}</span>
					</li>
				{/each}
			</ul>
		{:else}
			<p class="tron-text-muted text-sm">No practice sprints yet.</p>
		{/if}
		{#if data.canAddSprint}
			<form method="POST" action="?/sprint" use:enhance class="flex flex-wrap items-end gap-3">
				<label class="min-w-48 flex-1">
					<span class={labelCls}>Practice</span>
					<input name="title" class={field} required maxlength="200" />
				</label>
				<label class="w-28">
					<span class={labelCls}>Estimate (days)</span>
					<input name="estimateDays" class={field} type="number" min="0.25" max="30" step="0.25" value="0.5" required />
				</label>
				<button type="submit" class={btn}>Add Practice Sprint</button>
			</form>
		{/if}
	</section>

	{#if earlier.length}
		<section class={card}>
			<h3 class="tron-text-primary text-lg font-semibold">Earlier Versions</h3>
			{#each earlier as r (r.id)}
				<details class="rounded border border-[var(--color-tron-border)] px-3 py-2">
					<summary class="tron-text-secondary cursor-pointer text-sm">{day(r.savedAt)}</summary>
					{#each FIELDS as f (f.key)}
						<div class="mt-2">
							<h4 class={labelCls}>{f.label}</h4>
							<p class="tron-text-primary whitespace-pre-wrap break-words text-sm">{r[f.key] || '—'}</p>
						</div>
					{/each}
				</details>
			{/each}
		</section>
	{/if}
</div>

<script lang="ts">
	// One issue. The HTML comes from the escape-first renderer on the server (voice-memos/markdown.ts).
	// An admin can edit a draft and publish it; a published issue is read-only.
	import { invalidateAll } from '$app/navigation';
	import { listApi, btn, btnPrimary, chip } from '$lib/components/list/list-client';

	let { data } = $props();
	type Source = { ref: string; kind: string; id: string; label: string; href: string };
	const issue = $derived(data.issue);
	const sources = $derived(issue.sources as Source[]);
	const draft = $derived(issue.status === 'draft');

	let editing = $state(false);
	let text = $state('');
	let busy = $state(false);
	let error = $state('');
	let confirmPublish = $state(false);

	const KIND: Record<string, string> = { eod: 'End-of-day notes', meeting: 'Meetings', plan: 'Plans', task: 'Tasks', experiment: 'Experiment notes' };
	const groups = $derived(
		Object.keys(KIND)
			.map((kind) => ({ kind, label: KIND[kind], items: sources.filter((s) => s.kind === kind) }))
			.filter((g) => g.items.length)
	);
	const fmt = (d: string) => new Date(d).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
	const fmtDay = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
	const card = 'rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)]';

	function startEdit() {
		text = issue.markdown;
		error = '';
		editing = true;
	}
	async function call(path: string, method: 'POST' | 'PATCH', body?: unknown) {
		if (busy) return false;
		busy = true;
		error = '';
		const res = await listApi(path, method, body);
		busy = false;
		if (!res.ok) {
			error = res.error;
			return false;
		}
		await invalidateAll();
		return true;
	}
	async function save() {
		if (await call(`/api/hub/newsletter/${issue.id}`, 'PATCH', { markdown: text })) editing = false;
	}
	async function publish() {
		if (await call(`/api/hub/newsletter/${issue.id}/publish`, 'POST')) confirmPublish = false;
	}
</script>

<header class="space-y-1">
	<a href="/list/newsletter" class="tron-text-muted text-sm underline">Newsletter</a>
	<h2 class="tron-text-primary flex flex-wrap items-center gap-2 break-words text-2xl font-bold">
		{issue.title}
		{#if draft}
			<span class={chip} style="background: rgba(245,158,11,0.15); color: #f59e0b;">Draft</span>
		{:else}
			<span class={chip} style="background: rgba(52,211,153,0.15); color: #34d399;">Published</span>
		{/if}
	</h2>
	<p class="tron-text-secondary text-sm">
		{fmtDay(issue.week)} to {fmtDay(issue.weekEnd)}
		{#if issue.generatedAt} · Written {fmt(issue.generatedAt)}{issue.generatedBy ? ` by ${issue.generatedBy}` : ''}{/if}
		{#if issue.editedAt} · Edited {fmt(issue.editedAt)}{issue.editedBy ? ` by ${issue.editedBy}` : ''}{/if}
		{#if issue.publishedAt} · Published {fmt(issue.publishedAt)}{issue.publishedBy ? ` by ${issue.publishedBy}` : ''}{/if}
	</p>
	{#if draft && !issue.llmUsed}
		<p class="tron-text-muted text-sm">
			This is a plain listing of the week's records.{issue.llmError ? ` ${issue.llmError}` : ''}
		</p>
	{/if}
</header>

{#if draft && data.isAdmin}
	<div class="flex flex-wrap items-center gap-2">
		{#if editing}
			<button type="button" class={btnPrimary} onclick={save} disabled={busy}>{busy ? 'Saving…' : 'Save'}</button>
			<button type="button" class={btn} onclick={() => (editing = false)} disabled={busy}>Cancel</button>
		{:else if confirmPublish}
			<span class="tron-text-secondary text-sm">Publish this issue to the team? It cannot be edited after.</span>
			<button type="button" class={btnPrimary} onclick={publish} disabled={busy}>{busy ? 'Publishing…' : 'Yes, publish'}</button>
			<button type="button" class={btn} onclick={() => (confirmPublish = false)} disabled={busy}>Cancel</button>
		{:else}
			<button type="button" class={btn} onclick={startEdit}>Edit</button>
			<button type="button" class={btnPrimary} onclick={() => (confirmPublish = true)}>Publish</button>
		{/if}
	</div>
{/if}
{#if error}<p class="text-sm" style="color: #f87171;" role="alert">{error}</p>{/if}

{#if editing}
	<textarea
		bind:value={text}
		rows="24"
		aria-label="Newsletter text"
		class="w-full rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-tertiary)] p-3 text-sm tron-text-primary"
		style="font-family: ui-monospace, monospace;"
	></textarea>
{:else}
	<!-- eslint-disable-next-line svelte/no-at-html-tags -- escape-first renderer, see voice-memos/markdown.ts -->
	<article class="{card} issue-body tron-text-primary break-words p-4 text-sm">{@html issue.html}</article>
{/if}

<section class={card}>
	<h3 class="tron-text-secondary border-b border-[var(--color-tron-border)] px-3 py-2 text-sm font-bold uppercase tracking-wide">
		Sources ({sources.length})
	</h3>
	{#if sources.length === 0}
		<p class="tron-text-muted px-3 py-3 text-sm">No records went into this issue.</p>
	{:else}
		{#each groups as g (g.kind)}
			<h4 class="tron-text-muted px-3 pt-3 text-xs font-semibold">{g.label}</h4>
			<ul class="divide-y divide-[var(--color-tron-border)]">
				{#each g.items as s (s.ref)}
					<li>
						<a href={s.href} class="flex min-h-11 items-center px-3 py-2 text-sm tron-text-primary hover:bg-[var(--color-tron-bg-tertiary)]">
							<span class="min-w-0 break-words">{s.label}</span>
						</a>
					</li>
				{/each}
			</ul>
		{/each}
	{/if}
</section>

<style>
	.issue-body :global(.md-h1),
	.issue-body :global(.md-h2),
	.issue-body :global(.md-h3) {
		font-weight: 700;
		margin: 1.1rem 0 0.35rem;
	}
	.issue-body :global(.md-h1) {
		font-size: 1.25rem;
	}
	.issue-body :global(.md-h2) {
		font-size: 1.1rem;
		color: var(--color-tron-cyan);
	}
	.issue-body :global(.md-h3) {
		font-size: 0.95rem;
	}
	.issue-body :global(:first-child) {
		margin-top: 0;
	}
	.issue-body :global(.md-p) {
		margin: 0.45rem 0;
		line-height: 1.6;
	}
	.issue-body :global(.md-ul),
	.issue-body :global(.md-ol) {
		margin: 0.3rem 0 0.6rem 1.25rem;
		line-height: 1.55;
	}
	.issue-body :global(.md-ul) {
		list-style: disc;
	}
	.issue-body :global(.md-ol) {
		list-style: decimal;
	}
	.issue-body :global(li) {
		margin: 0.3rem 0;
	}
	.issue-body :global(.md-link) {
		color: var(--color-tron-cyan);
		text-decoration: underline;
	}
	.issue-body :global(.md-code) {
		font-family: ui-monospace, monospace;
		font-size: 0.85em;
		padding: 0 0.25rem;
		border-radius: 0.25rem;
		background: var(--color-tron-bg-tertiary);
	}
</style>

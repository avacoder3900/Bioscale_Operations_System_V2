<script lang="ts">
	// Newsletter index. An admin writes a draft for a week here; the draft is read, edited and published on its own page.
	import { goto } from '$app/navigation';
	import { listApi, btn, btnPrimary, chip } from '$lib/components/list/list-client';

	let { data } = $props();
	type Issue = {
		id: string; week: string; weekEnd: string; title: string; status: 'draft' | 'published';
		generatedAt: string | null; llmUsed: boolean; publishedAt: string | null; publishedBy: string | null; sourceCount: number;
	};
	const issues = $derived(data.issues as Issue[]);
	let picked = $state('');
	const week = $derived(picked || (data.thisWeek as string));
	let busy = $state(false);
	let error = $state('');

	const fmt = (d: string) => new Date(d).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
	const fmtDay = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
	const existing = $derived(issues.find((i) => i.week === week));

	async function generate() {
		if (busy) return;
		busy = true;
		error = '';
		const res = await listApi<{ newsletter: { id: string } }>('/api/hub/newsletter/generate', 'POST', { week });
		busy = false;
		if (!res.ok) {
			error = res.error;
			return;
		}
		await goto(`/list/newsletter/${res.data.newsletter.id}`, { invalidateAll: true });
	}
</script>

<header class="flex flex-wrap items-baseline justify-between gap-2">
	<h2 class="tron-text-primary text-2xl font-bold">Newsletter</h2>
	<p class="tron-text-secondary text-sm">{issues.length} {issues.length === 1 ? 'issue' : 'issues'}</p>
</header>

{#if data.isAdmin}
	<section class="space-y-2 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-3">
		<div class="flex flex-wrap items-center gap-2">
			<label class="tron-text-secondary text-sm" for="newsletter-week">Week</label>
			<select id="newsletter-week" value={week} onchange={(e) => (picked = e.currentTarget.value)} class="min-h-11 rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-tertiary)] px-2 text-sm tron-text-primary">
				<option value={data.thisWeek}>This week ({fmtDay(data.thisWeek)})</option>
				<option value={data.lastWeek}>Last week ({fmtDay(data.lastWeek)})</option>
			</select>
			<button type="button" class={btnPrimary} onclick={generate} disabled={busy || existing?.status === 'published'}>
				{busy ? 'Writing…' : existing?.status === 'draft' ? 'Rewrite draft' : 'Write draft'}
			</button>
		</div>
		{#if existing?.status === 'published'}
			<p class="tron-text-muted text-sm">This week is already published.</p>
		{:else if existing?.status === 'draft'}
			<p class="tron-text-muted text-sm">Rewriting replaces the draft, including any edits.</p>
		{/if}
		{#if error}<p class="text-sm" style="color: #f87171;" role="alert">{error}</p>{/if}
	</section>
{/if}

{#if issues.length === 0}
	<p class="tron-text-muted py-8 text-center text-sm">No newsletters yet.</p>
{:else}
	<div class="space-y-2">
		{#each issues as n (n.id)}
			<a
				href="/list/newsletter/{n.id}"
				class="block rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-3 hover:border-[var(--color-tron-cyan)]"
			>
				<div class="flex flex-wrap items-center gap-1.5">
					<span class="tron-text-primary min-w-0 break-words text-base font-bold">{n.title}</span>
					{#if n.status === 'published'}
						<span class={chip} style="background: rgba(52,211,153,0.15); color: #34d399;">Published</span>
					{:else}
						<span class={chip} style="background: rgba(245,158,11,0.15); color: #f59e0b;">Draft</span>
					{/if}
				</div>
				<p class="tron-text-secondary mt-1 flex flex-wrap gap-x-3 text-xs">
					<span>{fmtDay(n.week)} to {fmtDay(n.weekEnd)}</span>
					<span>{n.sourceCount} {n.sourceCount === 1 ? 'source' : 'sources'}</span>
					{#if n.status === 'published' && n.publishedAt}
						<span>Published {fmt(n.publishedAt)}{n.publishedBy ? ` by ${n.publishedBy}` : ''}</span>
					{:else if n.generatedAt}
						<span>Written {fmt(n.generatedAt)}{n.llmUsed ? '' : ', plain listing'}</span>
					{/if}
				</p>
			</a>
		{/each}
	</div>
{/if}

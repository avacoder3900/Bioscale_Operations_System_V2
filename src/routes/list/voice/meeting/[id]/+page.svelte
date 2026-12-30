<script lang="ts">
	// One meeting (hub PRD 14 C3): its plans, loose tasks, decisions, open questions and transcript.
	import { invalidateAll } from '$app/navigation';
	import { LIST_STATUS_META, type ListStatus } from '$lib/shared/list-status';
	import { chip } from '$lib/components/list/list-client';

	let { data } = $props();
	const m = $derived(data.meeting);
	type Task = { id: string; trackingNumber: string | null; title: string; listStatus: ListStatus; assignee: string | null; archived: boolean };
	const tasks = $derived(data.looseTasks as Task[]);

	let busy = $state(false);
	let error = $state<string | null>(null);
	let result = $state<string | null>(null);

	async function rerun() {
		if (busy) return;
		busy = true;
		error = null;
		result = null;
		try {
			const res = await fetch(`/api/list-voice/meetings/${m.id}/rerun`, { method: 'POST' });
			const out = await res.json().catch(() => ({}));
			if (!res.ok) throw new Error(out?.error ?? `Request failed (${res.status})`);
			result = out.working ? 'Reading the meeting. This can take a few minutes.' : (out.effect?.message ?? null);
			await invalidateAll();
		} catch (e: any) {
			error = e?.message ?? 'Something went wrong';
		} finally {
			busy = false;
		}
	}

	// While the parser is working, look again every few seconds.
	$effect(() => {
		if (m.state !== 'working') return;
		const t = setInterval(() => invalidateAll(), 5000);
		return () => clearInterval(t);
	});

	const when = (d: string) => new Date(d).toLocaleDateString('en-US', { timeZone: 'America/Chicago', year: 'numeric', month: 'short', day: 'numeric' });
	const STATE: Record<string, { label: string; color: string }> = {
		working: { label: 'Working', color: 'var(--color-tron-cyan)' },
		failed: { label: 'Failed', color: 'var(--color-tron-red)' },
		not_parsed: { label: 'Not Parsed Yet', color: '#f59e0b' },
		parsed: { label: 'Parsed', color: '#34d399' }
	};
	const card = 'rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)]';
	const h3 = 'tron-text-secondary border-b border-[var(--color-tron-border)] px-3 py-2 text-sm font-bold uppercase tracking-wide';
	const empty = 'tron-text-muted px-3 py-3 text-sm';
	const btn =
		'rounded-lg border border-[var(--color-tron-border)] px-3 py-1.5 text-sm font-medium text-[var(--color-tron-text-secondary)] hover:border-[var(--color-tron-cyan)] hover:text-[var(--color-tron-cyan)] disabled:opacity-40';
</script>

<svelte:head><title>{m.title}</title></svelte:head>

<header class="space-y-1">
	<a href="/list/voice" class="tron-text-muted text-sm underline">Voice Notes</a>
	<h2 class="tron-text-primary flex flex-wrap items-center gap-2 break-words text-2xl font-bold">
		{m.title}
		<span class={chip} style="background: color-mix(in srgb, {STATE[m.state].color} 15%, transparent); color: {STATE[m.state].color};" data-meeting-state={m.state}>
			{STATE[m.state].label}
		</span>
	</h2>
	<p class="tron-text-secondary flex flex-wrap gap-x-3 text-sm">
		<span>{when(m.recordedAt)}</span>
		{#if m.speaker}<span>{m.speaker}</span>{/if}
		<span>{m.wordCount} Words</span>
		{#if m.source === 'paste'}<span>Pasted</span>{/if}
	</p>
	{#if m.state === 'failed' && m.error}
		<p class="text-sm" style="color: var(--color-tron-red);" role="alert">{m.error}</p>
	{:else if m.message}
		<p class="tron-text-secondary text-sm" role="status">{m.message}</p>
	{/if}
	{#if m.state === 'not_parsed' && data.llmReady}
		<p class="tron-text-secondary text-sm" role="status">An LLM key is set now. Press Re-Run to read this meeting.</p>
	{/if}
	{#if error}<p class="text-sm" style="color: var(--color-tron-red);" role="alert">{error}</p>{/if}
	{#if result}<p class="tron-text-secondary text-sm" role="status">{result}</p>{/if}
	{#if data.canWrite}
		<button type="button" class={btn} disabled={busy || m.state === 'working'} onclick={rerun}>
			{busy || m.state === 'working' ? 'Working…' : m.state === 'failed' ? 'Retry' : 'Re-Run'}
		</button>
	{/if}
</header>

<section class={card}>
	<h3 class={h3}>Plans {data.plans.length}</h3>
	{#if data.plans.length === 0}
		<p class={empty}>No plans.</p>
	{:else}
		<ul class="divide-y divide-[var(--color-tron-border)]">
			{#each data.plans as p (p.id)}
				<li>
					<a href="/list/plans/{p.id}" class="flex min-h-11 flex-wrap items-center gap-1.5 px-3 py-2 text-sm hover:bg-[var(--color-tron-bg-tertiary)]">
						<span class="tron-text-primary min-w-0 flex-1 basis-48 break-words font-medium">{p.title}</span>
						<span class="tron-text-secondary text-xs">{p.steps} {p.steps === 1 ? 'Step' : 'Steps'}</span>
						{#if p.status === 'draft'}
							<span class="tron-text-secondary text-xs">Waiting {p.waitingDays} {p.waitingDays === 1 ? 'Day' : 'Days'}{p.reviewer ? ` For ${p.reviewer}` : ''}</span>
							<span class={chip} style="background: rgba(245,158,11,0.15); color: #f59e0b;">Draft</span>
						{:else if p.status === 'superseded'}
							<span class="{chip} tron-text-muted bg-[var(--color-tron-bg-tertiary)]">Superseded</span>
						{:else}
							<span class={chip} style="background: rgba(52,211,153,0.15); color: #34d399;">Final</span>
						{/if}
					</a>
				</li>
			{/each}
		</ul>
	{/if}
</section>

<section class={card}>
	<h3 class={h3}>Loose Tasks {tasks.length}</h3>
	{#if tasks.length === 0}
		<p class={empty}>No loose tasks.</p>
	{:else}
		<ul class="divide-y divide-[var(--color-tron-border)]">
			{#each tasks as t (t.id)}
				<li>
					<a href="/list/item/{t.id}" class="flex min-h-11 flex-wrap items-center gap-1.5 px-3 py-2 text-sm hover:bg-[var(--color-tron-bg-tertiary)]">
						<span class="tron-text-primary min-w-0 flex-1 basis-48 break-words">
							{#if t.trackingNumber}<span class="tron-text-muted text-xs">{t.trackingNumber}</span>{/if}
							{t.title}
						</span>
						{#if t.assignee}<span class="tron-text-secondary text-xs">{t.assignee}</span>{/if}
						{#if t.archived}<span class="{chip} tron-text-muted bg-[var(--color-tron-bg-tertiary)]">Archived</span>{/if}
						<span class={chip} style="background: {LIST_STATUS_META[t.listStatus].color}22; color: {LIST_STATUS_META[t.listStatus].color};">{LIST_STATUS_META[t.listStatus].label}</span>
					</a>
				</li>
			{/each}
		</ul>
	{/if}
</section>

<section class={card}>
	<h3 class={h3}>Decisions {m.decisions.length}</h3>
	{#if m.decisions.length === 0}
		<p class={empty}>No decisions.</p>
	{:else}
		<ul class="list-disc space-y-1 py-2 pl-8 pr-3 text-sm text-[var(--color-tron-text-primary)]">
			{#each m.decisions as d, i (i)}<li class="break-words">{d}</li>{/each}
		</ul>
	{/if}
</section>

<section class={card}>
	<h3 class={h3}>Open Questions {m.openQuestions.length}</h3>
	{#if m.openQuestions.length === 0}
		<p class={empty}>No open questions.</p>
	{:else}
		<ul class="list-disc space-y-1 py-2 pl-8 pr-3 text-sm text-[var(--color-tron-text-primary)]">
			{#each m.openQuestions as q, i (i)}<li class="break-words">{q}</li>{/each}
		</ul>
	{/if}
</section>

<section class={card}>
	<details>
		<summary class="{h3} cursor-pointer border-b-0">Transcript</summary>
		<div class="tron-text-primary max-h-[70vh] overflow-y-auto whitespace-pre-wrap break-words border-t border-[var(--color-tron-border)] px-3 py-2 text-sm leading-relaxed">{m.transcript}</div>
	</details>
</section>

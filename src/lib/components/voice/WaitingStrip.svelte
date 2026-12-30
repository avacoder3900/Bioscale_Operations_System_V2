<script lang="ts">
	// Hub PRD 06 §8: the "Waiting for you" strip on /list — end-of-day changes to
	// someone else's item that this person may confirm or reject (they spoke the
	// note, or they own the item), and what the parser could not place (R36).
	// Self-contained: reads GET /api/list-voice/waiting and writes through
	// /api/list-voice/proposals/[kanbanMemoId] and /api/list-voice/waiting/dismiss.
	// Renders nothing when nothing is waiting.
	import { onMount } from 'svelte';

	interface Pending {
		kanbanMemoId: string;
		voiceMemoId: string;
		index: number;
		taskId: string;
		title: string;
		ownerUsername: string | null;
		speaker: string | null;
		mine: boolean;
		state: string;
		change: string;
		stale: boolean;
		problems: string[];
	}
	interface Unresolved {
		memoId: string;
		title: string | null;
		recordedAt: string;
		lines: string[];
	}

	/** Called after a change was confirmed, rejected or dismissed, so the page can reload its items. */
	let { onchange }: { onchange?: () => void } = $props();

	let pending = $state<Pending[]>([]);
	let unresolved = $state<Unresolved[]>([]);
	let busy = $state<string | null>(null);
	let error = $state<string | null>(null);

	async function load() {
		try {
			const res = await fetch('/api/list-voice/waiting');
			if (!res.ok) return;
			const out = await res.json();
			pending = out.pending ?? [];
			unresolved = out.unresolved ?? [];
		} catch {
			// The strip is an extra; the list works without it.
		}
	}
	onMount(load);

	async function post(key: string, path: string, body: unknown) {
		busy = key;
		error = null;
		try {
			const res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
			const out = await res.json().catch(() => ({}));
			if (!res.ok) throw new Error(out?.error ?? `Request failed (${res.status})`);
			const failed = (out?.results ?? []).find((r: { error?: string }) => r.error);
			if (failed) error = failed.error;
			await load();
			onchange?.();
		} catch (e) {
			error = (e as Error)?.message ?? 'Something went wrong';
		} finally {
			busy = null;
		}
	}
	const key = (p: Pending) => `${p.kanbanMemoId}:${p.index}`;
	const decide = (p: Pending, decision: 'confirm' | 'reject') =>
		post(key(p), `/api/list-voice/proposals/${p.kanbanMemoId}`, { decisions: [{ index: p.index, decision }] });
	const dismiss = (u: Unresolved) => post(`u:${u.memoId}`, '/api/list-voice/waiting/dismiss', { memoId: u.memoId });

	const btn =
		'min-h-11 rounded-lg border border-[var(--color-tron-border)] px-3 py-1.5 text-sm font-medium text-[var(--color-tron-text-secondary)] hover:border-[var(--color-tron-cyan)] hover:text-[var(--color-tron-cyan)] disabled:opacity-40';
	const muted = 'text-[var(--color-tron-text-secondary)]';
</script>

{#if pending.length || unresolved.length}
	<section class="space-y-2 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-3" aria-label="Waiting For You">
		<h3 class="text-sm font-semibold text-[var(--color-tron-text-primary)]">Waiting For You</h3>
		{#if error}<p class="text-sm" style="color: var(--color-tron-red);" role="alert">{error}</p>{/if}
		<ul class="space-y-2">
			{#each pending as p (key(p))}
				<li class="space-y-1 text-sm" style={p.stale ? 'opacity: 0.55;' : ''}>
					<div class="text-[var(--color-tron-text-primary)]">
						{p.title}
						{#if p.stale}<span class={muted}> · Stale</span>{/if}
					</div>
					<div class={muted}>
						{p.mine ? `Your end of day, ${p.ownerUsername ?? 'someone'}'s item` : `End of day from ${p.speaker ?? 'someone'}`}{p.change ? ` · ${p.change}` : ''}
					</div>
					{#if p.problems.length}<div style="color: var(--color-tron-red);">{p.problems.join(' ')}</div>{/if}
					<div class="flex flex-wrap gap-2">
						<button type="button" class={btn} disabled={busy === key(p)} onclick={() => decide(p, 'confirm')}>Confirm</button>
						<button type="button" class={btn} disabled={busy === key(p)} onclick={() => decide(p, 'reject')}>Reject</button>
					</div>
				</li>
			{/each}
			{#each unresolved as u (u.memoId)}
				<li class="space-y-1 text-sm">
					{#each u.lines as line, i (i)}
						<div class={muted}>{line}</div>
					{/each}
					<div class="flex flex-wrap items-center gap-2">
						<a class="underline decoration-dotted" style="color: var(--color-tron-cyan);" href="/list/voice">{u.title ?? 'Voice Note'}</a>
						<button type="button" class={btn} disabled={busy === `u:${u.memoId}`} onclick={() => dismiss(u)}>Dismiss</button>
					</div>
				</li>
			{/each}
		</ul>
	</section>
{/if}

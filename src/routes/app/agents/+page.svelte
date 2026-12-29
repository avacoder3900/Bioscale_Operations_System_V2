<script lang="ts">
	import { invalidateAll } from '$app/navigation';

	let { data }: { data: any } = $props();

	let busy = $state<string | null>(null);
	let confirmStop = $state<string | null>(null);
	let message = $state<{ text: string; error: boolean } | null>(null);

	const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');

	async function stop(id: string) {
		if (confirmStop !== id) {
			confirmStop = id;
			return;
		}
		confirmStop = null;
		busy = id;
		message = null;
		try {
			const res = await fetch(`/api/hub/sessions/${id}/stop`, { method: 'POST' });
			const out = await res.json().catch(() => ({}));
			message = res.ok ? { text: 'Stop requested', error: false } : { text: out.error ?? out.message ?? `Could not stop (${res.status})`, error: true };
			await invalidateAll();
		} catch {
			message = { text: 'No connection. Nothing was sent.', error: true };
		} finally {
			busy = null;
		}
	}
</script>

<div class="flex flex-col gap-3">
	{#if !data.spawnEnabled}
		<p class="app-msg error">Agent sessions are switched off.</p>
	{:else if data.runner.silent}
		<p class="app-msg error">⚠ Runner silent{data.runner.lastSeenAt ? ` since ${when(data.runner.lastSeenAt)}` : ''}</p>
	{/if}

	{#if message}
		<p class="app-msg" class:error={message.error} role={message.error ? 'alert' : 'status'}>{message.text}</p>
	{/if}

	<div class="flex items-center justify-between">
		<h2 class="font-bold">Live</h2>
		<button type="button" class="app-btn" onclick={() => invalidateAll()}>Refresh</button>
	</div>

	<ul class="flex flex-col gap-2">
		{#each data.live as s (s.id)}
			<li class="session">
				<div class="flex items-start justify-between gap-2">
					<span class="font-semibold">{s.taskTitle ?? s.sessionName ?? s.id}</span>
					<span class="shrink-0 text-sm capitalize live">{s.stopRequested ? 'Stopping' : s.status}</span>
				</div>
				<p class="app-muted">{s.trackingNumber ?? ''} · {s.requestedBy?.username ?? ''} · {when(s.requestedAt)}</p>
				{#if s.lastNote}<p class="app-muted clamp">{s.lastNote}</p>{/if}
				<div class="mt-2 flex gap-2">
					{#if s.remoteUrl}
						<a class="app-btn flex-1" href={s.remoteUrl} target="_blank" rel="noopener noreferrer">Open Session</a>
					{/if}
					{#if !s.stopRequested}
						<button type="button" class="app-btn app-btn-danger flex-1" disabled={busy === s.id} onclick={() => stop(s.id)}>
							{confirmStop === s.id ? 'Confirm Stop' : 'Stop'}
						</button>
					{/if}
				</div>
			</li>
		{/each}
	</ul>

	{#if data.live.length === 0}
		<p class="app-muted">No live sessions.</p>
	{/if}

	{#if data.ended.length}
		<h2 class="mt-2 font-bold">Recent</h2>
		<ul class="flex flex-col gap-2">
			{#each data.ended as s (s.id)}
				<li class="session">
					<div class="flex items-start justify-between gap-2">
						<span class="font-semibold">{s.taskTitle ?? s.sessionName ?? s.id}</span>
						<span class="app-muted shrink-0 capitalize">{s.receipt?.endedReason ?? s.status}</span>
					</div>
					<p class="app-muted">{s.trackingNumber ?? ''} · {s.requestedBy?.username ?? ''} · {when(s.endedAt ?? s.requestedAt)}</p>
					{#if s.receipt?.summary}<p class="app-muted clamp">{s.receipt.summary}</p>{:else if s.error}<p class="app-muted clamp">{s.error}</p>{/if}
				</li>
			{/each}
		</ul>
	{/if}
</div>

<style>
	.session {
		padding: 0.7rem 0.8rem;
		background: var(--color-tron-bg-card);
		border: 1px solid var(--color-tron-border);
		border-radius: 0.6rem;
	}
	.clamp {
		display: -webkit-box;
		-webkit-line-clamp: 3;
		line-clamp: 3;
		-webkit-box-orient: vertical;
		overflow: hidden;
		overflow-wrap: anywhere;
	}
	.live {
		color: var(--color-tron-green);
	}
</style>

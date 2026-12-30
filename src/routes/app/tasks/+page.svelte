<script lang="ts">
	import { invalidateAll } from '$app/navigation';

	type Item = { id: string; trackingNumber: string | null; title: string; listStatus: string; dueDate: string | null; waitingOn: string | null; activeSession: { id: string; status: string } | null; goalTitle?: string | null };

	let { data }: { data: { items: Item[]; canWrite: boolean; canSpawn: boolean } } = $props();

	let title = $state('');
	let busy = $state<string | null>(null);
	let message = $state<{ text: string; error: boolean } | null>(null);
	let spawnFor = $state<Item | null>(null);
	let password = $state('');

	const open = $derived(data.items.filter((i) => i.listStatus !== 'done' && i.listStatus !== 'dropped'));
	const done = $derived(data.items.filter((i) => i.listStatus === 'done'));

	const LABEL: Record<string, string> = { on_list: 'On List', doing: 'Doing', waiting: 'Waiting' };

	async function call(key: string, url: string, method: string, body: unknown, okText?: string): Promise<boolean> {
		busy = key;
		message = null;
		try {
			const res = await fetch(url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
			const out = await res.json().catch(() => ({}));
			if (!res.ok) {
				message = { text: out.error ?? out.message ?? `Could not save (${res.status})`, error: true };
				return false;
			}
			if (okText) message = { text: okText, error: false };
			await invalidateAll();
			return true;
		} catch {
			message = { text: 'No connection. Nothing was saved.', error: true };
			return false;
		} finally {
			busy = null;
		}
	}

	async function add(e: SubmitEvent) {
		e.preventDefault();
		const t = title.trim();
		if (!t) return;
		if (await call('add', '/api/list/items', 'POST', { title: t, assigneeId: 'me' })) title = '';
	}

	const setStatus = (item: Item, status: string) => call(item.id, `/api/list/items/${item.id}`, 'PATCH', { status });

	async function spawn(e: SubmitEvent) {
		e.preventDefault();
		if (!spawnFor) return;
		const item = spawnFor;
		if (await call('spawn', `/api/list/items/${item.id}/spawn`, 'POST', { password }, `Agent requested for ${item.trackingNumber ?? item.title}`)) {
			spawnFor = null;
		}
		password = '';
	}
</script>

<div class="flex flex-col gap-3">
	{#if message && !spawnFor}
		<p class="app-msg" class:error={message.error} role={message.error ? 'alert' : 'status'}>{message.text}</p>
	{/if}

	{#if data.canWrite}
		<form class="flex gap-2" onsubmit={add}>
			<input class="app-input" placeholder="New Task" autocomplete="off" bind:value={title} />
			<button type="submit" class="app-btn app-btn-primary shrink-0" disabled={busy === 'add' || !title.trim()}>Add</button>
		</form>
	{/if}

	<ul class="flex flex-col gap-2">
		{#each open as item (item.id)}
			<li class="task">
				<div class="flex items-start justify-between gap-2">
					<span class="font-semibold">{item.title}</span>
					<span class="status shrink-0" class:doing={item.listStatus === 'doing'} class:waiting={item.listStatus === 'waiting'}>{LABEL[item.listStatus] ?? item.listStatus}</span>
				</div>
				<p class="app-muted">
					{item.trackingNumber ?? ''}{item.dueDate ? ` · Due ${item.dueDate.slice(0, 10)}` : ''}{item.waitingOn ? ` · Waiting On ${item.waitingOn}` : ''}{item.activeSession ? ` · Agent ${item.activeSession.status}` : ''}{item.goalTitle ? `${item.trackingNumber || item.dueDate || item.waitingOn || item.activeSession ? ' · ' : ''}${item.goalTitle}` : ''}
				</p>
				{#if data.canWrite}
					<div class="mt-2 flex gap-2">
						{#if item.listStatus !== 'doing'}
							<button type="button" class="app-btn task-btn flex-1" disabled={busy === item.id} onclick={() => setStatus(item, 'doing')}>Start</button>
						{/if}
						<button type="button" class="app-btn app-btn-primary task-btn flex-1" disabled={busy === item.id} onclick={() => setStatus(item, 'done')}>Done</button>
						{#if data.canSpawn && !item.activeSession}
							<button type="button" class="app-btn task-btn flex-1" onclick={() => { spawnFor = item; password = ''; message = null; }}>Send Agent</button>
						{/if}
					</div>
				{/if}
			</li>
		{/each}
	</ul>

	{#if open.length === 0}
		<p class="app-muted">Nothing open.</p>
	{/if}

	{#if done.length}
		<h2 class="mt-2 font-bold">Done Today</h2>
		<ul class="flex flex-col gap-1">
			{#each done as item (item.id)}
				<li class="app-muted line-through">{item.title}</li>
			{/each}
		</ul>
	{/if}
</div>

{#if spawnFor}
	<div class="app-sheet-backdrop" role="presentation" onclick={(e) => { if (e.target === e.currentTarget && busy !== 'spawn') spawnFor = null; }}>
		<form class="app-sheet flex flex-col gap-4" onsubmit={spawn}>
			<div>
				<h2 class="text-lg font-bold">Send Agent</h2>
				<p class="app-muted">{spawnFor.trackingNumber ?? ''} {spawnFor.title}</p>
			</div>
			<input class="app-input" type="password" placeholder="BIMS Password" autocomplete="current-password" bind:value={password} />
			{#if message?.error}
				<p class="app-msg error" role="alert">{message.text}</p>
			{/if}
			<div class="grid grid-cols-2 gap-2">
				<button type="button" class="app-btn" disabled={busy === 'spawn'} onclick={() => (spawnFor = null)}>Cancel</button>
				<button type="submit" class="app-btn app-btn-primary" disabled={busy === 'spawn' || !password}>{busy === 'spawn' ? 'Sending' : 'Send'}</button>
			</div>
		</form>
	</div>
{/if}

<style>
	.task {
		padding: 0.7rem 0.8rem;
		background: var(--color-tron-bg-card);
		border: 1px solid var(--color-tron-border);
		border-radius: 0.6rem;
	}
	.task-btn {
		padding: 0.5rem 0.4rem;
		font-size: 0.9rem;
		white-space: nowrap;
	}
	.status {
		font-size: 0.75rem;
		color: var(--color-tron-text-secondary);
	}
	.status.doing {
		color: var(--color-tron-green);
	}
	.status.waiting {
		color: var(--color-tron-yellow);
	}
</style>

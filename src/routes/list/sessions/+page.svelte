<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import { invalidateAll } from '$app/navigation';
	import { type HubSession, STATUS_LABEL, isLive, fmtTime, stopSession, setSpawnEnabled, loadSession } from '$lib/components/hub/sessions-client';

	let { data } = $props();
	const allSessions = $derived(data.sessions as unknown as HubSession[]);
	const anyLive = $derived(allSessions.some((s) => isLive(s.status)));
	let filter = $state<'live' | 'all' | 'mine'>('all');
	const sessions = $derived(
		filter === 'live'
			? allSessions.filter((s) => isLive(s.status))
			: filter === 'mine'
				? allSessions.filter((s) => s.requestedBy?._id === data.userId || s.forUser?._id === data.userId)
				: allSessions
	);
	const progress = $derived((data.progress ?? {}) as Record<string, { at: string | null; text: string }>);
	const noStartNote = $derived(new Set((data.noStartNote ?? []) as string[]));
	const runner = $derived(data.runner as { lastSeenAt: string | null; id: string | null; silent: boolean });

	// Row detail: the frozen start package is fetched when a row is opened.
	let openId = $state<string | null>(null);
	let detail = $state<Record<string, HubSession>>({});
	async function toggleRow(s: HubSession) {
		openId = openId === s.id ? null : s.id;
		if (openId && !detail[s.id]) {
			try {
				detail[s.id] = await loadSession(s.id);
			} catch (e: any) {
				error = e?.message ?? 'Could not load the session';
			}
		}
	}
	const ago = (iso: string | null) => {
		if (!iso) return '';
		const sec = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
		return sec < 90 ? `${sec} s ago` : sec < 5400 ? `${Math.round(sec / 60)} min ago` : fmtTime(iso);
	};
	const runtime = (s: HubSession) => {
		if (!s.startedAt) return '';
		const min = Math.max(0, Math.round(((s.endedAt ? new Date(s.endedAt).getTime() : Date.now()) - new Date(s.startedAt).getTime()) / 60000));
		return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
	};

	let stoppingAll = $state(false);
	async function stopAll() {
		const live = allSessions.filter((s) => isLive(s.status) && !s.stopRequested);
		if (!live.length || !confirm(`Stop ${live.length} live session${live.length === 1 ? '' : 's'}?`)) return;
		stoppingAll = true;
		error = null;
		for (const s of live) {
			try {
				await stopSession(s.id);
			} catch (e: any) {
				error = e?.message ?? 'Could not stop every session';
			}
		}
		stoppingAll = false;
		await invalidateAll();
	}

	let busyId = $state<string | null>(null);
	let switching = $state(false);
	let error = $state<string | null>(null);

	let timer: ReturnType<typeof setInterval> | null = null;
	onMount(() => {
		// Live sessions change on their own; refresh while there are any.
		timer = setInterval(() => {
			if (anyLive && document.visibilityState === 'visible') void invalidateAll();
		}, 5000);
		const hash = location.hash.slice(1);
		const linked = hash ? allSessions.find((s) => s.id === hash) : null;
		if (linked) void toggleRow(linked);
	});
	onDestroy(() => {
		if (timer) clearInterval(timer);
	});

	const mayStop = (s: HubSession) =>
		isLive(s.status) && !s.stopRequested && (data.isAdmin || s.requestedBy?._id === data.userId || s.forUser?._id === data.userId);

	async function stop(s: HubSession) {
		busyId = s.id;
		error = null;
		try {
			await stopSession(s.id);
			await invalidateAll();
		} catch (e: any) {
			error = e?.message ?? 'Could not stop the session';
		} finally {
			busyId = null;
		}
	}

	async function toggleSpawn() {
		switching = true;
		error = null;
		try {
			await setSpawnEnabled(!data.spawnEnabled);
			await invalidateAll();
		} catch (e: any) {
			error = e?.message ?? 'Could not change the switch';
		} finally {
			switching = false;
		}
	}

	const statusColor = (status: string) =>
		status === 'running'
			? 'var(--color-tron-cyan)'
			: status === 'failed'
				? 'var(--color-tron-red)'
				: 'var(--color-tron-text-secondary)';
	const th = 'px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide text-[var(--color-tron-text-secondary)]';
	const td = 'px-3 py-2 align-top text-sm text-[var(--color-tron-text-primary)]';
	const btn =
		'rounded-lg border border-[var(--color-tron-border)] px-3 py-1.5 text-sm font-medium text-[var(--color-tron-text-secondary)] hover:border-[var(--color-tron-cyan)] hover:text-[var(--color-tron-cyan)] disabled:opacity-40';
</script>

<svelte:head><title>Agent sessions</title></svelte:head>

<div class="space-y-5">
	<div class="flex flex-wrap items-center justify-between gap-3">
		<div>
			<h2 class="tron-text-primary text-2xl font-bold">Agent sessions</h2>
			<p class="text-sm text-[var(--color-tron-text-secondary)]">
				Claude Code sessions started from list items. Each one ends 24 hours after it starts.
			</p>
		</div>
		<a class={btn} href="/list">Back to my list</a>
	</div>

	<section class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-4">
		<div>
			<div class="font-medium text-[var(--color-tron-text-primary)]">
				Spawning is
				<span style={data.spawnEnabled ? 'color: var(--color-tron-cyan);' : 'color: var(--color-tron-red);'}>
					{data.spawnEnabled ? 'on' : 'off'}
				</span>
			</div>
			<div class="text-xs text-[var(--color-tron-text-secondary)]">
				{data.spawnEnabled
					? 'People with the agent:run permission can start sessions.'
					: 'No new sessions start, and waiting requests are not picked up. Running sessions keep going until stopped.'}
			</div>
		</div>
		<div class="text-sm" role="status" style={runner.silent ? 'color: var(--color-tron-red);' : 'color: var(--color-tron-text-secondary);'}>
			{#if runner.silent}
				⚠ Mini silent since {runner.lastSeenAt ? fmtTime(runner.lastSeenAt) : 'setup (it has never checked in)'}
			{:else}
				Mini last seen {ago(runner.lastSeenAt)}
			{/if}
		</div>
		{#if data.isAdmin}
			<div class="flex flex-wrap gap-2">
				<button type="button" class={btn} disabled={switching} onclick={toggleSpawn}>
					{switching ? 'Saving…' : data.spawnEnabled ? 'Switch Spawning Off' : 'Switch Spawning On'}
				</button>
				<button type="button" class={btn} disabled={stoppingAll || !anyLive} onclick={stopAll}>
					{stoppingAll ? 'Stopping…' : 'Stop All'}
				</button>
			</div>
		{/if}
	</section>

	<div class="flex gap-2" role="group" aria-label="Filter">
		{#each [['all', 'All'], ['live', 'Live'], ['mine', 'Mine']] as [key, label] (key)}
			<button type="button" class={btn} aria-pressed={filter === key} style={filter === key ? 'border-color: var(--color-tron-cyan); color: var(--color-tron-cyan);' : ''} onclick={() => (filter = key as typeof filter)}>
				{label}
			</button>
		{/each}
	</div>

	{#if error}
		<p class="text-sm" style="color: var(--color-tron-red);" role="alert">{error}</p>
	{/if}

	{#if sessions.length === 0}
		<p class="rounded-lg border border-[var(--color-tron-border)] p-6 text-center text-sm text-[var(--color-tron-text-secondary)]">
			No agent sessions here.
		</p>
	{:else}
		<div class="overflow-x-auto rounded-lg border border-[var(--color-tron-border)]">
			<table class="w-full min-w-[56rem] border-collapse">
				<thead class="bg-[var(--color-tron-bg-secondary)]">
					<tr>
						<th class={th}>Task</th>
						<th class={th}>Requested by</th>
						<th class={th}>For</th>
						<th class={th}>Status</th>
						<th class={th}>Started</th>
						<th class={th}>Ends</th>
						<th class={th}>Runtime</th>
						<th class={th}>Last note</th>
						<th class={th}>Receipt</th>
						<th class={th}><span class="sr-only">Actions</span></th>
					</tr>
				</thead>
				<tbody>
					{#each sessions as s (s.id)}
						<tr class="border-t border-[var(--color-tron-border)]" id={s.id}>
							<td class={td}>
								<a class="font-medium hover:underline" href={s.forUser?._id ? `/list/person/${s.forUser._id}` : '/list/holding'}>{s.taskTitle ?? s.taskId}</a>
								<div class="text-xs text-[var(--color-tron-text-secondary)]">
									{s.trackingNumber ?? ''}{s.trackingNumber && s.sessionName ? ' · ' : ''}<span class="font-mono">{s.sessionName ?? ''}</span>
								</div>
							</td>
							<td class={td}>
								{s.requestedBy?.username ?? ''}
								<div class="text-xs text-[var(--color-tron-text-secondary)]">{fmtTime(s.requestedAt)}</div>
							</td>
							<td class={td}>{s.forUser?.username ?? 'holding'}</td>
							<td class={td}>
								<span class="font-medium" style={`color: ${statusColor(s.status)};`}>{STATUS_LABEL[s.status] ?? s.status}</span>
								{#if s.stopRequested && isLive(s.status)}
									<div class="text-xs text-[var(--color-tron-text-secondary)]">Stop requested</div>
								{/if}
								{#if s.error}
									<div class="text-xs" style="color: var(--color-tron-red);">{s.error}</div>
								{/if}
							</td>
							<td class={td}>{fmtTime(s.startedAt)}</td>
							<td class={td}>{s.endedAt ? fmtTime(s.endedAt) : fmtTime(s.expiresAt)}</td>
							<td class={td}>{runtime(s)}</td>
							<td class={`${td} max-w-[16rem]`}>{#if noStartNote.has(s.id)}<span class="mb-1 inline-block rounded px-1.5 py-0.5 text-xs font-semibold" style="background: rgba(245,158,11,0.15); color: #f59e0b;" data-no-start-note>No Start Note</span>{/if}{#if progress[s.id]}<span class="line-clamp-4 block text-xs" data-progress-note>{progress[s.id].text}</span>{/if}<span class="line-clamp-3 block text-xs text-[var(--color-tron-text-secondary)]">{s.lastNote ?? ''}</span></td>
							<td class={`${td} max-w-[20rem]`}>
								{#if s.receipt}
									<div class="line-clamp-4 whitespace-pre-line text-xs">{s.receipt.summary ?? ''}</div>
									<div class="text-xs text-[var(--color-tron-text-secondary)]">
										{s.receipt.endedReason ?? ''} · {s.receipt.commits.length} commits · {s.receipt.filesChanged ?? 0} files
									</div>
								{/if}
							</td>
							<td class={td}>
								<div class="flex flex-col items-start gap-1">
									{#if mayStop(s)}
										<button type="button" class={btn} disabled={busyId === s.id} onclick={() => stop(s)}>
											{busyId === s.id ? 'Stopping…' : s.status === 'requested' ? 'Cancel' : 'Stop'}
										</button>
									{/if}
									<button type="button" class="text-xs underline text-[var(--color-tron-text-secondary)]" aria-expanded={openId === s.id} onclick={() => toggleRow(s)}>
										{openId === s.id ? 'Hide Detail' : 'Detail'}
									</button>
								</div>
							</td>
						</tr>
						{#if openId === s.id}
							<tr class="border-t border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)]">
								<td class={td} colspan="10">
									<div class="grid gap-3 text-xs sm:grid-cols-2">
										<div class="space-y-1">
											<div>Requested {fmtTime(s.requestedAt)} · Claimed {fmtTime(s.claimedAt ?? null) || '—'} · Started {fmtTime(s.startedAt) || '—'} · Ended {fmtTime(s.endedAt) || '—'}</div>
											<div>Runner {s.runnerId ?? '—'} · Work area {s.workArea} · Branch {s.branch ?? '—'}</div>
											{#if s.stopRequestedBy}
												<div>Stop requested by {s.stopRequestedBy.username} {fmtTime(s.stopRequestedAt ?? null)}</div>
											{/if}
											{#if s.remoteUrl && /^https:\/\/claude\.ai\//.test(s.remoteUrl)}
												<a class="underline" style="color: var(--color-tron-cyan);" href={s.remoteUrl} target="_blank" rel="noopener noreferrer">Open Session</a>
											{/if}
											{#if s.error}
												<div style="color: var(--color-tron-red);">Error: {s.error}</div>
											{/if}
										</div>
										<div class="space-y-1">
											{#if s.receipt}
												<div class="font-semibold">Receipt · {s.receipt.endedReason ?? ''} · {s.receipt.commits.length} commits · {s.receipt.filesChanged ?? 0} files changed</div>
												<pre class="max-h-64 overflow-auto whitespace-pre-wrap">{s.receipt.summary ?? ''}</pre>
												{#each s.receipt.commits as c (c)}
													<div class="font-mono">{c}</div>
												{/each}
											{:else}
												<div>No receipt yet.</div>
											{/if}
										</div>
									</div>
									<details class="mt-3 text-xs">
										<summary class="cursor-pointer font-semibold">Start Package</summary>
										<pre class="mt-2 max-h-96 overflow-auto whitespace-pre-wrap">{detail[s.id] ? JSON.stringify(detail[s.id].startPackage ?? null, null, 2) : 'Loading…'}</pre>
									</details>
								</td>
							</tr>
						{/if}
					{/each}
				</tbody>
			</table>
		</div>
	{/if}
</div>

<script lang="ts">
	/**
	 * Teleop Sessions on the Teach tab, under the Teleop Controls card (moved
	 * off History › Arm Sessions, 2026-12-10). The old arm session log
	 * (RobotArmRun): type and status filters, 50 per page, newest first.
	 * Its own Hide / Show, hidden by default (2026-12-10), independent of
	 * Teleop Controls; rows are fetched from ./teach/sessions only while it is
	 * shown, on Show and on every filter / page change, so a Teach page load
	 * runs no query for them.
	 */
	import { HideToggle } from '$lib/robot-arm/hide-toggle.svelte';

	const ENDPOINT = '/manufacturing/cart-mfg/robot-arm/teach/sessions';
	const TYPES = ['teleop', 'record', 'replay', 'calibrate', 'task'];
	const STATUSES = ['running', 'completed', 'failed', 'cancelled'];

	type SessionRow = {
		_id: string;
		runId: string;
		type: string;
		status: string;
		startedAt: string | null;
		endedAt: string | null;
		triggeredBy?: { username?: string } | null;
		lotId?: string | null;
	};

	let type = $state<string | null>(null);
	let status = $state<string | null>(null);
	let page = $state(1);
	let runs = $state<SessionRow[]>([]);
	let total = $state(0);
	let pageSize = $state(50);
	let loading = $state(true);
	let loadError = $state<string | null>(null);
	const panel = new HideToggle('robot-arm:teleop-sessions-hidden');

	$effect(() => {
		if (panel.hidden) return;
		const p = new URLSearchParams();
		if (type) p.set('type', type);
		if (status) p.set('status', status);
		if (page > 1) p.set('page', String(page));
		const ctrl = new AbortController();
		loading = true;
		loadError = null;
		fetch(`${ENDPOINT}?${p}`, { signal: ctrl.signal })
			.then(async (res) => {
				if (!res.ok) throw new Error(`Could not load sessions (${res.status})`);
				const body = await res.json();
				runs = body.runs as SessionRow[];
				total = body.total;
				pageSize = body.pageSize;
				loading = false;
			})
			.catch((e: unknown) => {
				if (ctrl.signal.aborted) return;
				loadError = e instanceof Error ? e.message : 'Could not load sessions';
				loading = false;
			});
		return () => ctrl.abort();
	});

	const totalPages = $derived(Math.max(1, Math.ceil(total / pageSize)));

	function pickType(t: string) {
		type = type === t ? null : t;
		page = 1;
	}
	function pickStatus(s: string) {
		status = status === s ? null : s;
		page = 1;
	}

	function statusColor(s: string): string {
		if (s === 'running' || s === 'pending') return 'text-yellow-400';
		if (s === 'completed') return 'text-green-400';
		if (s === 'failed') return 'text-red-400';
		if (s === 'cancelled' || s === 'stopped') return 'text-gray-400';
		return 'text-[var(--color-tron-text-secondary)]';
	}

	function formatTime(iso: string | null | undefined): string {
		if (!iso) return '—';
		const d = new Date(iso);
		const date = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
		const time = d
			.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true })
			.replace(' ', '')
			.toLowerCase();
		return `${date}, ${time}`;
	}

	const chip = 'rounded border px-2 py-1 transition-colors';
	const chipOn = 'border-[var(--color-tron-cyan)] text-[var(--color-tron-cyan)]';
	const chipOff = 'border-[var(--color-tron-border)] text-[var(--color-tron-text-secondary)]';
	const pageBtn = 'rounded border border-[var(--color-tron-border)] px-2 py-1 transition-colors hover:border-[var(--color-tron-cyan)] hover:text-[var(--color-tron-cyan)]';
</script>

<section class="space-y-3 rounded border p-3 sm:p-4" style="border-color: var(--color-tron-border); background: var(--color-tron-surface);">
	<div class="flex items-center justify-between gap-2">
		<h2 class="text-[length:var(--teach-teleop-sessions-heading,14px)] font-semibold tracking-wide" style="color: var(--color-tron-text)">Teleop Sessions</h2>
		<button type="button" onclick={() => panel.toggle()} class="rounded border px-2 py-0.5 text-[length:var(--teach-teleop-sessions-hide-button,12px)]" style="border-color: var(--color-tron-cyan); color: var(--color-tron-cyan)" aria-expanded={!panel.hidden}>{panel.hidden ? 'Show' : 'Hide'}</button>
	</div>

	{#if !panel.hidden}

	<div class="flex flex-wrap gap-2 text-xs">
		<span style="color: var(--color-tron-text-secondary)" class="self-center pr-1">Type:</span>
		{#each TYPES as t (t)}
			<button type="button" onclick={() => pickType(t)} class="{chip} {type === t ? chipOn : chipOff}" aria-pressed={type === t}>
				{t[0].toUpperCase() + t.slice(1)}
			</button>
		{/each}
		<span style="color: var(--color-tron-text-secondary)" class="self-center pl-3 pr-1">Status:</span>
		{#each STATUSES as s (s)}
			<button type="button" onclick={() => pickStatus(s)} class="{chip} {status === s ? chipOn : chipOff}" aria-pressed={status === s}>
				{s[0].toUpperCase() + s.slice(1)}
			</button>
		{/each}
	</div>

	{#if loadError}
		<p class="py-4 text-center text-sm text-red-400">{loadError}</p>
	{:else if loading && runs.length === 0}
		<p class="py-4 text-center text-sm" style="color: var(--color-tron-text-secondary)">Loading</p>
	{:else if runs.length === 0}
		<p class="py-4 text-center text-sm" style="color: var(--color-tron-text-secondary)">No Matching Sessions</p>
	{:else}
		<div class="overflow-x-auto rounded-lg border border-[var(--color-tron-border)]" class:opacity-60={loading}>
			<table class="w-full text-sm">
				<thead class="border-b border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] text-left text-xs uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">
					<tr>
						<th class="px-3 py-2">Type</th>
						<th class="px-3 py-2">Status</th>
						<th class="px-3 py-2">Triggered By</th>
						<th class="px-3 py-2">Lot</th>
						<th class="px-3 py-2">Started</th>
						<th class="px-3 py-2">Ended</th>
						<th class="px-3 py-2">Run ID</th>
					</tr>
				</thead>
				<tbody style="color: var(--color-tron-text)">
					{#each runs as run (run._id)}
						<tr class="border-b border-[var(--color-tron-border)]/50 last:border-b-0">
							<td class="px-3 py-2">
								<a href="/manufacturing/cart-mfg/robot-arm/history/{run._id}" class="hover:underline" style="color: var(--color-tron-cyan)">{run.type}</a>
							</td>
							<td class="px-3 py-2 {statusColor(run.status)}">{run.status}</td>
							<td class="px-3 py-2">{run.triggeredBy?.username ?? '—'}</td>
							<td class="px-3 py-2 text-xs" style="color: var(--color-tron-text-secondary)">{run.lotId ?? '—'}</td>
							<td class="px-3 py-2 text-xs" style="color: var(--color-tron-text-secondary)">{formatTime(run.startedAt)}</td>
							<td class="px-3 py-2 text-xs" style="color: var(--color-tron-text-secondary)">{formatTime(run.endedAt)}</td>
							<td class="truncate px-3 py-2 font-mono text-xs" style="color: var(--color-tron-text-secondary)" title={run.runId}>{run.runId}</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
	{/if}

	{#if totalPages > 1}
		<div class="flex items-center justify-between text-xs">
			<span style="color: var(--color-tron-text-secondary)">Page {page} of {totalPages} · {total} total</span>
			<div class="flex gap-2">
				{#if page > 1}
					<button type="button" onclick={() => (page -= 1)} disabled={loading} class={pageBtn} style="color: var(--color-tron-text)">← Prev</button>
				{/if}
				{#if page < totalPages}
					<button type="button" onclick={() => (page += 1)} disabled={loading} class={pageBtn} style="color: var(--color-tron-text)">Next →</button>
				{/if}
			</div>
		</div>
	{/if}
	{/if}
</section>

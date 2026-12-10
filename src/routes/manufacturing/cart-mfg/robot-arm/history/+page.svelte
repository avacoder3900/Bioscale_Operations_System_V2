<script lang="ts">
	/**
	 * History — wax-fill runs (what the line did, cart by cart). The arm
	 * session log moved to Teach › Teleop Sessions (2026-12-10).
	 */
	let { data } = $props();

	function statusColor(status: string): string {
		if (status === 'running' || status === 'pending') return 'text-yellow-400';
		if (status === 'completed') return 'text-green-400';
		if (status === 'failed') return 'text-red-400';
		if (status === 'cancelled' || status === 'stopped') return 'text-gray-400';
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

	function duration(start: string | null, end: string | null): string {
		if (!start || !end) return '—';
		const s = Math.max(0, Math.round((new Date(end).getTime() - new Date(start).getTime()) / 1000));
		if (s < 60) return `${s} s`;
		const m = Math.floor(s / 60);
		return m < 60 ? `${m} min ${s % 60} s` : `${Math.floor(m / 60)} h ${m % 60} min`;
	}

	function href(page: number): string {
		return page > 1 ? `?page=${page}` : '?';
	}

	let totalPages = $derived(Math.max(1, Math.ceil(data.total / data.pageSize)));
</script>

<div class="space-y-3">
	<div class="flex flex-wrap items-center justify-between gap-2">
		<h2 class="text-base font-semibold" style="color: var(--color-tron-cyan)">History</h2>
	</div>

	{#if data.loops.length === 0}
		<p class="py-8 text-center text-sm" style="color: var(--color-tron-text-secondary)">No Wax-Fill Runs</p>
	{:else}
		<div class="overflow-hidden rounded-lg border border-[var(--color-tron-border)]">
			<table class="w-full text-sm">
				<thead class="border-b border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] text-left text-xs uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">
					<tr>
						<th class="px-3 py-2">Started</th>
						<th class="px-3 py-2">By</th>
						<th class="px-3 py-2">Robot</th>
						<th class="px-3 py-2">Carts</th>
						<th class="px-3 py-2">Status</th>
						<th class="px-3 py-2">Took</th>
						<th class="px-3 py-2">Note</th>
					</tr>
				</thead>
				<tbody style="color: var(--color-tron-text)">
					{#each data.loops as l (l._id)}
						<tr class="border-b border-[var(--color-tron-border)]/50 last:border-b-0 align-top">
							<td class="whitespace-nowrap px-3 py-2 text-xs">{formatTime(l.startedAt)}</td>
							<td class="px-3 py-2 text-xs">{l.startedBy ?? '—'}</td>
							<td class="px-3 py-2 text-xs">{l.robot.name}</td>
							<td class="px-3 py-2 font-mono text-xs" title="filled / asked{l.skippedRuns ? ', skipped by the fail route' : ''}">
								{l.completedRuns} / {l.requestedRuns}{#if l.skippedRuns} <span style="color: #fbbf24">· {l.skippedRuns} skipped</span>{/if}
							</td>
							<td class="px-3 py-2 text-xs {statusColor(l.status)}">{l.status}</td>
							<td class="whitespace-nowrap px-3 py-2 text-xs" style="color: var(--color-tron-text-secondary)">{duration(l.startedAt, l.endedAt)}</td>
							<td class="px-3 py-2 text-[11px]" style="color: var(--color-tron-text-secondary)">
								{l.error ?? ''}
								{#if l.cycles.some((c) => c.barcode)}
									<details class="mt-1">
										<summary class="cursor-pointer">Carts</summary>
										<ul class="mt-1 space-y-0.5 font-mono">
											{#each l.cycles as c (c.index)}
												<li>#{c.index} {c.barcode ?? '—'} · {c.step}{c.error ? ` · ${c.error}` : ''}</li>
											{/each}
										</ul>
									</details>
								{/if}
							</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
	{/if}

	<!-- Pagination -->
	{#if totalPages > 1}
		<div class="flex items-center justify-between text-xs">
			<span style="color: var(--color-tron-text-secondary)">Page {data.page} of {totalPages} · {data.total} total</span>
			<div class="flex gap-2">
				{#if data.page > 1}
					<a href={href(data.page - 1)} class="rounded border border-[var(--color-tron-border)] px-2 py-1 transition-colors hover:border-[var(--color-tron-cyan)] hover:text-[var(--color-tron-cyan)]" style="color: var(--color-tron-text)">← Prev</a>
				{/if}
				{#if data.page < totalPages}
					<a href={href(data.page + 1)} class="rounded border border-[var(--color-tron-border)] px-2 py-1 transition-colors hover:border-[var(--color-tron-cyan)] hover:text-[var(--color-tron-cyan)]" style="color: var(--color-tron-text)">Next →</a>
				{/if}
			</div>
		</div>
	{/if}
</div>

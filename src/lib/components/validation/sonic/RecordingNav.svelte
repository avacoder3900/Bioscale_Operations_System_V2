<!--
	Move between sonic recordings from a recording's page: ◀ Previous / Next ▶ in
	the recordings list's order, a picker of every SONIC recording (SPU bubbles, then
	that SPU's recordings; optionally only the ones not analyzed), and "Next Not Analyzed":
	the next recording after this one without a current motion analysis (wraps around).
	Statuses: Analyzed (motion at the current MOTION_VERSION), Not Analyzed, Unusable.
-->
<script lang="ts" module>
	export interface NavItem {
		id: string;
		udi: string;
		at: string | null;
		fileName: string | null;
		status: 'analyzed' | 'not-analyzed' | 'unusable';
	}
</script>

<script lang="ts">
	import { goto } from '$app/navigation';
	import UnitPicker from '$lib/components/validation/UnitPicker.svelte';

	interface Props {
		items: NavItem[];
		currentId: string;
	}
	let { items, currentId }: Props = $props();

	let onlyTodo = $state(false);

	const idx = $derived(items.findIndex((r) => r.id === currentId));
	const current = $derived(idx >= 0 ? items[idx] : null);
	const prev = $derived(idx > 0 ? items[idx - 1] : null);
	const next = $derived(idx >= 0 && idx < items.length - 1 ? items[idx + 1] : null);
	const todo = (r: NavItem) => r.status === 'not-analyzed';
	const todoCount = $derived(items.filter(todo).length);
	/** The next recording after this one (wrapping) that still needs work. */
	const nextTodo = $derived.by(() => {
		if (!items.length) return null;
		for (let k = 1; k <= items.length; k++) {
			const r = items[(Math.max(idx, 0) + k) % items.length];
			if (r.id !== currentId && todo(r)) return r;
		}
		return null;
	});
	const shown = $derived(onlyTodo ? items.filter((r) => todo(r) || r.id === currentId) : items);

	const statusText: Record<NavItem['status'], string> = {
		analyzed: 'Analyzed',
		'not-analyzed': 'Not Analyzed',
		unusable: 'Unusable'
	};
	const pad2 = (n: number) => String(n).padStart(2, '0');
	/** "Dec 9 2026 22:42" (same as the recordings list). */
	const when = (iso: string | null) => {
		if (!iso) return '—';
		const d = new Date(iso);
		return `${d.toLocaleString('en-US', { month: 'short' })} ${d.getDate()} ${d.getFullYear()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
	};
	/** "BT-M01-0000-0210" → "SPU 210"; anything else unchanged (same as UnitPicker). */
	const short = (udi: string) => {
		if (udi === '?') return 'Unassigned';
		const m = /-0*(\d+)$/.exec(udi);
		return m ? `SPU ${m[1]}` : udi;
	};
	const label = (r: NavItem) => `${r.udi} · ${when(r.at)} · ${statusText[r.status]}`;

	// Picker panel: SPU bubbles (plus All), then the chosen SPU's recordings, newest first.
	let panelOpen = $state(false);
	let panelUnit = $state('');
	let root = $state<HTMLDivElement | null>(null);
	const panelUnits = $derived.by(() => {
		const seen = new Map<string, { id: string; udi: string }>();
		for (const r of shown) if (!seen.has(r.udi)) seen.set(r.udi, { id: r.udi, udi: r.udi === '?' ? 'Unassigned' : r.udi });
		return [...seen.values()];
	});
	const unitNow = $derived(panelUnits.some((u) => u.id === panelUnit) ? panelUnit : '');
	const panelRows = $derived(
		(unitNow ? shown.filter((r) => r.udi === unitNow) : shown)
			.slice()
			.sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''))
	);
	function togglePanel() {
		if (!panelOpen) panelUnit = current?.udi ?? '';
		panelOpen = !panelOpen;
	}
	/** Picking the SPU already shown goes back to All. */
	const pickUnit = (uid: string) => (panelUnit = uid === unitNow ? '' : uid);
	function onWindowPointer(e: PointerEvent) {
		if (panelOpen && root && !root.contains(e.target as Node)) panelOpen = false;
	}
	function onWindowKey(e: KeyboardEvent) {
		if (panelOpen && e.key === 'Escape') panelOpen = false;
	}

	function open(id: string) {
		panelOpen = false;
		if (id && id !== currentId) goto(`/validation/sonic/${id}`);
	}
</script>

<svelte:window onpointerdown={onWindowPointer} onkeydown={onWindowKey} />

<div bind:this={root} class="tron-card relative flex flex-wrap items-center gap-2 p-3 text-sm">
	<button type="button" disabled={!prev} onclick={() => prev && open(prev.id)} title={prev ? label(prev) : ''} class="rounded border border-[var(--color-tron-border)] px-3 disabled:opacity-40" style="min-height: 44px;">◀ Previous</button>
	<button
		type="button"
		onclick={togglePanel}
		aria-expanded={panelOpen}
		class="flex min-w-[260px] flex-1 items-center justify-between gap-2 rounded border px-3 text-left font-mono transition-colors hover:border-[var(--color-tron-blue)] hover:text-[var(--color-tron-blue)] {panelOpen
			? 'border-[var(--color-tron-cyan)] text-[var(--color-tron-cyan)]'
			: 'border-[var(--color-tron-border)] tron-text-primary'}"
		style="min-height: 44px;"
	>
		<span>{current ? `${short(current.udi)} · ${when(current.at)}` : 'Pick Recording'}</span>
		<span aria-hidden="true">{panelOpen ? '▲' : '▼'}</span>
	</button>
	<button type="button" disabled={!next} onclick={() => next && open(next.id)} title={next ? label(next) : ''} class="rounded border border-[var(--color-tron-border)] px-3 disabled:opacity-40" style="min-height: 44px;">Next ▶</button>
	<label class="inline-flex items-center gap-2 px-1" style="min-height: 44px;">
		<input type="checkbox" bind:checked={onlyTodo} class="h-5 w-5" />
		<span class="text-xs">Only Not Analyzed</span>
	</label>
	<button
		type="button"
		disabled={!nextTodo}
		onclick={() => nextTodo && open(nextTodo.id)}
		title={nextTodo ? label(nextTodo) : ''}
		class="rounded bg-[var(--color-tron-orange)] px-4 font-semibold text-[var(--color-tron-bg-primary)] disabled:opacity-40"
		style="min-height: 44px;"
	>
		Next Not Analyzed · {todoCount}
	</button>
	<span class="tron-text-muted w-full text-xs">Recording {idx >= 0 ? idx + 1 : '—'} Of {items.length}</span>

	{#if panelOpen}
		<div
			class="absolute left-0 right-0 top-full z-30 mt-1 space-y-3 rounded border border-[var(--color-tron-cyan)] bg-[var(--color-tron-bg-secondary)] p-3 shadow-lg"
		>
			<UnitPicker id="sonic-nav-units" filters={false} allLabel="All" value={unitNow} onpick={pickUnit} units={panelUnits} />
			<div class="grid max-h-[60vh] gap-2 overflow-y-auto" style="grid-template-columns: repeat(auto-fill, minmax(170px, 1fr));">
				{#each panelRows as r (r.id)}
					<button
						type="button"
						onclick={() => open(r.id)}
						aria-current={r.id === currentId ? 'true' : undefined}
						class="flex flex-col items-start justify-center rounded border px-3 py-1 text-left font-mono transition-colors hover:border-[var(--color-tron-blue)] hover:bg-[var(--color-tron-blue)]/20 hover:text-[var(--color-tron-blue)] {r.id === currentId
							? 'border-[var(--color-tron-cyan)] bg-[var(--color-tron-cyan)]/15 text-[var(--color-tron-cyan)]'
							: 'border-[var(--color-tron-border)] tron-text-primary'}"
						style="min-height: 44px;"
					>
						<span class="font-semibold">{when(r.at)}</span>
						{#if !unitNow}<span class="text-xs">{short(r.udi)}</span>{/if}
					</button>
				{:else}
					<p class="tron-text-muted px-3 text-sm">No Recordings</p>
				{/each}
			</div>
		</div>
	{/if}
</div>

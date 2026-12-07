<script lang="ts">
	/**
	 * Teach ▸ Step Programs ▸ one program (STEP-PROGRAM-1 §10): the OT-2 and Arm
	 * tracks side by side, grouped, signals labelled with their partner on the
	 * other track; number boxes for each step's values (Save Values); per-step
	 * structure buttons; the check panel; Recompile and Archive. Every change is
	 * re-checked on the server and the page reloads the program.
	 */
	import { deserialize } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import { SvelteMap } from 'svelte/reactivity';
	import StepCard from '$lib/components/step-program/StepCard.svelte';
	import CheckPanel from '$lib/components/step-program/CheckPanel.svelte';
	import { groupSteps, issuesByStep, signalMap, type EditTrack, type StructureOp } from '$lib/components/step-program/step-view';
	import type { StepProgramDetail } from '$lib/server/step-program/service';

	let { data } = $props();

	const BASE = '/manufacturing/cart-mfg/robot-arm/teach/step-programs';
	const detail = $derived(data.detail as StepProgramDetail | null);
	const program = $derived(detail?.program ?? null);
	const signals = $derived(program ? signalMap(program) : new Map());
	const issues = $derived(detail ? issuesByStep([...detail.check.errors, ...detail.check.warnings]) : new Map());
	const errorIssues = $derived(new Set(detail?.check.errors ?? []));
	const errorIds = $derived(new Set((detail?.check.errors ?? []).map((e) => e.stepId).filter((s): s is string => !!s)));

	// Value edits: key track|stepId|path → typed text and its number (null = not a number).
	type Edit = { track: EditTrack; stepId: string; path: string; raw: string; value: number | null };
	const edits = new SvelteMap<string, Edit>();
	const key = (t: EditTrack, id: string, p: string) => `${t}|${id}|${p}`;
	const dirty = $derived(edits.size > 0);
	const invalid = $derived([...edits.values()].some((e) => e.value === null));

	function valueOf(t: EditTrack, id: string, p: string, saved: number): number | string {
		const e = edits.get(key(t, id, p));
		return e ? e.raw : saved;
	}
	function onvalue(t: EditTrack, id: string, p: string, saved: number, raw: string, integer: boolean) {
		const k = key(t, id, p);
		const n = raw.trim() === '' ? NaN : Number(raw);
		const ok = Number.isFinite(n) && (!integer || Number.isInteger(n));
		if (ok && n === saved) edits.delete(k);
		else edits.set(k, { track: t, stepId: id, path: p, raw, value: ok ? n : null });
	}
	const isEdited = (t: EditTrack, id: string, p: string) => edits.has(key(t, id, p));

	let busy = $state(false);
	let msg = $state<{ text: string; ok: boolean } | null>(null);

	async function post(action: string, fields: Record<string, string>): Promise<boolean> {
		busy = true;
		msg = null;
		try {
			const fd = new FormData();
			for (const [k, v] of Object.entries(fields)) fd.set(k, v);
			const res = await fetch(`?/${action}`, { method: 'POST', body: fd, headers: { 'x-sveltekit-action': 'true' } });
			const r = deserialize(await res.text());
			if (r.type === 'success') {
				msg = { text: String((r.data as { success?: string } | undefined)?.success ?? 'Saved'), ok: true };
				await invalidateAll();
				return true;
			}
			if (r.type === 'redirect') {
				window.location.href = r.location;
				return true;
			}
			if (r.type === 'failure') msg = { text: String((r.data as { error?: string } | undefined)?.error ?? 'Failed'), ok: false };
			else if (r.type === 'error') msg = { text: r.error?.message ?? 'Failed', ok: false };
			return false;
		} catch (e) {
			msg = { text: e instanceof Error ? e.message : String(e), ok: false };
			return false;
		} finally {
			busy = false;
		}
	}

	async function saveValues() {
		if (!dirty || invalid) return;
		const list = [...edits.values()].map((e) => ({ track: e.track, stepId: e.stepId, path: e.path, value: e.value }));
		if (await post('saveValues', { edits: JSON.stringify(list) })) edits.clear();
	}

	function onstructure(op: StructureOp, track: 'ot2' | 'arm', stepId: string, extra: Record<string, string> = {}) {
		if (op === 'delete' && !confirm('Delete This Step?')) return;
		void post('structure', { op, track, stepId, ...extra });
	}

	async function recompile() {
		if (!confirm('Recompile? Edited Values Are Replaced.')) return;
		await post('recompile', {});
	}
	async function setArchived(archived: boolean) {
		if (archived && !confirm('Archive This Step Program?')) return;
		await post('archive', { archived: String(archived) });
	}

	const archived = $derived(!!detail?.archived);
	const valuesLocked = $derived(busy || archived);
	const structureLocked = $derived(busy || archived || dirty);
	const TRACKS: { key: 'ot2' | 'arm'; name: string }[] = [
		{ key: 'ot2', name: 'OT-2' },
		{ key: 'arm', name: 'Arm' }
	];
	const btn = 'rounded border px-3 py-1 text-[length:var(--sp-detail-button)] font-semibold disabled:opacity-40';
</script>

<div class="space-y-3">
	<a href={BASE} class="text-[length:var(--sp-detail-meta)] hover:underline" style="color: var(--color-tron-text-secondary)">Back</a>

	{#if data.loadError}
		<p class="rounded border border-red-500/40 bg-red-900/20 p-2 text-[length:var(--sp-detail-message)] text-red-300">{data.loadError}</p>
	{:else if detail && program}
		<div class="flex flex-wrap items-start justify-between gap-3">
			<div>
				<h2 class="text-[length:var(--sp-detail-title)] font-semibold" style="color: var(--color-tron-cyan)">
					{detail.name}
					<span class="ml-2 rounded border border-[var(--color-tron-cyan)]/50 px-2 py-0.5 align-middle text-[length:var(--sp-detail-chip)] font-semibold">Experimental</span>
					{#if archived}<span class="ml-1 rounded border border-[var(--color-tron-border)] px-2 py-0.5 align-middle text-[length:var(--sp-detail-chip)]" style="color: var(--color-tron-text-secondary)">Archived</span>{/if}
				</h2>
				<p class="text-[length:var(--sp-detail-meta)]" style="color: var(--color-tron-text-secondary)">
					{detail.robot.name} · {detail.fluid === 'wax' ? 'Wax' : 'Dry'} · {detail.carts} Cart{detail.carts === 1 ? '' : 's'}
					· {detail.options.liftMode === 'safeHeight' ? `Safe Height ${detail.options.safeTravelZ ?? ''}` : 'Home Lifts'}
					· Lookahead {detail.options.lookahead}
					· Cart Check {detail.options.cartCheck === 'prefetched' ? `Pre-fetched ${detail.options.cartCheckMaxAgeS ?? ''} s` : 'Live'}
					· Compiled {new Date(program.meta.compiledAt).toLocaleString()} By {program.meta.compiledBy}
					· <span class="font-mono" title={detail.stamp}>{detail.stamp.slice(0, 12)}</span>
				</p>
			</div>
			<div class="flex flex-wrap items-center gap-2">
				{#if dirty}<span class="rounded border border-[var(--color-tron-cyan)]/60 px-2 py-0.5 text-[length:var(--sp-detail-chip)] text-[var(--color-tron-cyan)]">Unsaved Changes</span>{/if}
				<button type="button" onclick={saveValues} disabled={!dirty || invalid || valuesLocked}
					class="{btn} border-[var(--color-tron-cyan)] bg-[var(--color-tron-cyan)]/15 text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/25">Save Values</button>
				{#if dirty}
					<button type="button" onclick={() => edits.clear()} disabled={busy} class="{btn} border-[var(--color-tron-border)]" style="color: var(--color-tron-text-secondary)">Discard</button>
				{/if}
				<button type="button" onclick={recompile} disabled={busy || archived || dirty} class="{btn} border-[var(--color-tron-border)] hover:border-[var(--color-tron-cyan)]" style="color: var(--color-tron-text)">Recompile</button>
				{#if archived}
					<button type="button" onclick={() => setArchived(false)} disabled={busy} class="{btn} border-[var(--color-tron-border)] hover:border-[var(--color-tron-cyan)]" style="color: var(--color-tron-text)">Restore</button>
				{:else}
					<button type="button" onclick={() => setArchived(true)} disabled={busy || dirty} class="{btn} border-red-500/50 text-red-300 hover:bg-red-900/25">Archive</button>
				{/if}
			</div>
		</div>

		{#if msg}<p class="rounded border p-2 text-[length:var(--sp-detail-message)] {msg.ok ? 'border-green-500/30 bg-green-900/15 text-green-300' : 'border-red-500/40 bg-red-900/20 text-red-300'}">{msg.text}</p>{/if}
		{#if invalid}<p class="text-[length:var(--sp-detail-message)] text-red-300">Invalid Value</p>{/if}

		<CheckPanel check={detail.check} />

		<div class="grid grid-cols-1 gap-3 lg:grid-cols-2">
			{#each TRACKS as t (t.key)}
				<section class="min-w-0 space-y-2 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] p-3">
					<h3 class="text-[length:var(--sp-detail-track-heading)] font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">{t.name} · {program.tracks[t.key].length}</h3>
					{#each groupSteps(program.tracks[t.key]) as g, gi (gi)}
						<div class="space-y-1.5">
							{#if g.group}<div class="pt-1 text-[length:var(--sp-detail-group)] font-semibold uppercase tracking-wider text-[var(--color-tron-cyan)]">{g.group}</div>{/if}
							{#each g.steps as s (s.id)}
								<StepCard step={s} track={t.key} {valueOf} {onvalue} {isEdited} {signals} {issues} {errorIds} {errorIssues} structural={true} {valuesLocked} {structureLocked} {onstructure} />
							{/each}
						</div>
					{/each}
				</section>
			{/each}
		</div>

		<section class="space-y-2 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] p-3">
			<h3 class="text-[length:var(--sp-detail-track-heading)] font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">Safe Stop</h3>
			<div class="grid grid-cols-1 gap-1.5 md:grid-cols-2 xl:grid-cols-3">
				{#each program.safeStop as s (s.id)}
					<StepCard step={s} track="safeStop" {valueOf} {onvalue} {isEdited} {signals} {issues} {errorIds} {errorIssues} structural={false} {valuesLocked} {structureLocked} {onstructure} />
				{/each}
			</div>
		</section>
	{/if}
</div>

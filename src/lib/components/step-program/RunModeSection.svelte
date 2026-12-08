<script lang="ts">
	/**
	 * Run tab ▸ Setup ▸ Run Mode (STEP-PROGRAM-1, reworked 2026-12-07): a toggle,
	 * Python Protocol or Step Program. It flips at once and saves in the background
	 * (no page reload); a refused save flips it back with the reason. It sits inside the
	 * Setup form: the Step Program settings below it appear only in Step Program
	 * mode and are saved by Save Setup with the rest of Setup.
	 */
	import { deserialize } from '$app/forms';
	import type { StepProgramPanelData } from './step-view';

	let {
		panel,
		robotId,
		mode = $bindable('protocol')
	}: { panel: StepProgramPanelData; robotId: string | null; mode?: 'protocol' | 'step-program' } = $props();
	let cartCheck = $state<'live' | 'prefetched'>('live');
	$effect(() => {
		cartCheck = panel.options.cartCheck;
	});
	let saving = $state(false);
	let error = $state<string | null>(null);
	const runActive = $derived(!!panel.activeRun);

	async function setMode(next: 'protocol' | 'step-program') {
		if (!robotId || saving || next === mode) return;
		const prev = mode;
		mode = next;
		saving = true;
		error = null;
		try {
			const fd = new FormData();
			fd.set('robotId', robotId);
			fd.set('mode', next);
			const res = await fetch('?/saveRunMode', { method: 'POST', body: fd, headers: { 'x-sveltekit-action': 'true' } });
			const r = deserialize(await res.text());
			if (r.type !== 'success') {
				mode = prev;
				if (r.type === 'failure') error = String((r.data as { error?: string } | undefined)?.error ?? 'Failed');
				else error = r.type === 'error' ? (r.error?.message ?? 'Failed') : 'Failed';
			}
		} catch (e) {
			mode = prev;
			error = e instanceof Error ? e.message : String(e);
		} finally {
			saving = false;
		}
	}

	const seg = 'px-4 py-1.5 text-[length:var(--runmode-toggle)] font-bold transition-colors disabled:opacity-40';
	const on = 'bg-[var(--color-tron-cyan)]/20 text-[var(--color-tron-cyan)]';
	const off = 'text-[var(--color-tron-text-secondary)] hover:text-[var(--color-tron-text)]';
	const box = 'rounded border border-[var(--color-tron-border)] bg-black/30 px-2 py-1.5 text-[length:var(--runmode-field-value)]';
</script>

{#if panel.available && robotId}
	<fieldset class="rounded border border-[var(--color-tron-border)] p-2 space-y-2">
		<legend class="px-1 text-[length:var(--runmode-heading)]" style="color: var(--color-tron-text-secondary)">Run Mode</legend>
		<div class="inline-flex overflow-hidden rounded border border-[var(--color-tron-cyan)]/50" role="group" aria-label="Run Mode">
			<button type="button" onclick={() => void setMode('protocol')} disabled={saving || runActive} aria-pressed={mode === 'protocol'}
				class="{seg} {mode === 'protocol' ? on : off}">Python Protocol</button>
			<button type="button" onclick={() => void setMode('step-program')} disabled={saving} aria-pressed={mode === 'step-program'}
				class="{seg} border-l border-[var(--color-tron-cyan)]/50 {mode === 'step-program' ? on : off}">Step Program</button>
		</div>
		{#if mode === 'step-program'}
			<span class="ml-2 rounded border border-[var(--color-tron-cyan)]/50 px-2 py-0.5 align-middle text-[length:var(--runmode-chip)] font-bold uppercase text-[var(--color-tron-cyan)]">Experimental</span>
		{/if}
		{#if error}<p class="text-[length:var(--runmode-message)] text-red-300">{error}</p>{/if}

		{#if mode === 'step-program'}
			<div class="flex flex-wrap items-center gap-x-6 gap-y-2">
				<label class="flex items-center gap-2 text-[length:var(--runmode-field-label)]" style="color: var(--color-tron-text-secondary)">
					Cart Check
					<select name="stepCartCheck" bind:value={cartCheck} class={box} style="color: var(--color-tron-text)">
						<option value="live">Live</option>
						<option value="prefetched">Pre-fetched</option>
					</select>
				</label>
				{#if cartCheck === 'prefetched'}
					<label class="flex items-center gap-2 text-[length:var(--runmode-field-label)]" style="color: var(--color-tron-text-secondary)">
						Snapshot Max Age (s)
						<input name="stepCartCheckMaxAgeS" type="number" min="60" max="14400" step="1" value={panel.options.cartCheckMaxAgeS} required
							class="w-24 font-mono {box}" style="color: var(--color-tron-text)" />
					</label>
				{:else}
					<input type="hidden" name="stepCartCheckMaxAgeS" value={panel.options.cartCheckMaxAgeS} />
				{/if}
				<label class="flex items-center gap-2 text-[length:var(--runmode-field-label)]" style="color: var(--color-tron-text-secondary)">
					Touch Tip Speed (mm/s)
					<input name="stepTouchTipSpeed" type="number" min="1" max="80" step="any" value={panel.options.touchTipSpeed} required
						class="w-20 font-mono {box}" style="color: var(--color-tron-text)" />
				</label>
				<label class="flex items-center gap-2 text-[length:var(--runmode-field-label)]" style="color: var(--color-tron-text-secondary)">
					Touch Tip Radius
					<input name="stepTouchTipRadius" type="number" min="0.1" max="1" step="any" value={panel.options.touchTipRadius} required
						class="w-20 font-mono {box}" style="color: var(--color-tron-text)" />
				</label>
			</div>
		{/if}
	</fieldset>
{/if}

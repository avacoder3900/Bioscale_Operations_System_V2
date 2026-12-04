<script lang="ts">
	/**
	 * Run tab ▸ Setup ▸ Run Mode (STEP-PROGRAM-1 §9.4, §10): Protocol (the loop on
	 * this page) or Step Program (experimental), per robot, saved only on Save Run
	 * Mode. Shows why Step Program is not ready, the runner and the robot software,
	 * and the version warning.
	 */
	import { enhance } from '$app/forms';
	import type { StepProgramPanelData } from './step-view';

	let { panel, robotId }: { panel: StepProgramPanelData; robotId: string | null } = $props();

	let mode = $state<'protocol' | 'step-program'>('protocol');
	$effect(() => {
		mode = panel.mode;
	});
	let saving = $state(false);
	const r = $derived(panel.readiness);
	const when = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : '');
	// Step Program can be chosen when ready, or kept when it is already the mode.
	const stepDisabled = $derived(!r?.ready && panel.mode !== 'step-program');
</script>

<div class="mt-4 border-t border-[var(--color-tron-border)] pt-3 space-y-2 text-[length:var(--runmode-text)]">
	<div class="flex items-center justify-between gap-2">
		<span class="text-[length:var(--runmode-heading)] font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">Run Mode</span>
		{#if panel.mode === 'step-program'}
			<span class="rounded border border-[var(--color-tron-cyan)]/50 px-2 py-0.5 text-[length:var(--runmode-chip)] font-bold uppercase text-[var(--color-tron-cyan)]">Step Program</span>
		{/if}
	</div>
	{#if !panel.available}
		<p class="text-[length:var(--runmode-text)]" style="color: var(--color-tron-text-secondary)">{panel.error ?? 'Step Programs Not Available'}</p>
	{:else if !robotId}
		<p class="text-[length:var(--runmode-text)]" style="color: var(--color-tron-text-secondary)">No OT-2 Chosen</p>
	{:else}
		<form method="POST" action="?/saveRunMode"
			use:enhance={() => { saving = true; return async ({ update }) => { saving = false; await update({ reset: false }); }; }}
			class="flex flex-wrap items-center gap-2">
			<input type="hidden" name="robotId" value={robotId} />
			<select name="mode" bind:value={mode} disabled={saving}
				class="rounded border border-[var(--color-tron-border)] bg-black/30 px-2 py-1.5 text-[length:var(--runmode-select)]" style="color: var(--color-tron-text)">
				<option value="protocol">Protocol</option>
				<option value="step-program" disabled={stepDisabled}>Step Program</option>
			</select>
			<span class="rounded border border-[var(--color-tron-cyan)]/50 px-2 py-0.5 text-[length:var(--runmode-chip)] font-bold uppercase text-[var(--color-tron-cyan)]">Experimental</span>
			<button type="submit" disabled={saving || mode === panel.mode || (mode === 'step-program' && stepDisabled) || (mode === 'protocol' && !!r?.activeRunId)}
				class="ml-auto rounded border border-[var(--color-tron-cyan)] bg-[var(--color-tron-cyan)]/15 px-4 py-1.5 text-[length:var(--runmode-button)] font-bold text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/25 disabled:opacity-40">
				{saving ? 'Saving…' : 'Save Run Mode'}
			</button>
		</form>
		{#if panel.error}<p class="text-[length:var(--runmode-detail)] text-red-300">{panel.error}</p>{/if}
		{#if r}
			{#if r.reasons.length}
				<ul class="text-[length:var(--runmode-detail)]" style="color: var(--color-tron-text-secondary)">
					{#each r.reasons as reason (reason)}<li>· {reason}</li>{/each}
				</ul>
			{/if}
			<dl class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-[length:var(--runmode-detail)]" style="color: var(--color-tron-text-secondary)">
				<dt>Runner</dt>
				<dd style="color: var(--color-tron-text)">
					{#if r.runner}
						<span class="font-mono">{r.runner.deviceId}</span> · {r.runner.version} · Last Seen {when(r.runner.lastSeenAt)}
						{#if r.runner.armLink !== null} · Arm Link {r.runner.armLink ? 'Up' : 'Down'}{/if}
					{:else}
						Not Seen
					{/if}
				</dd>
				<dt>Robot Software</dt>
				<dd class="font-mono" style="color: var(--color-tron-text)">{r.runner?.robotSoftware ?? '—'}</dd>
			</dl>
			{#if r.versionWarning}
				<p class="rounded border border-amber-500/50 bg-amber-900/15 px-2 py-1 text-[length:var(--runmode-detail)] font-semibold text-amber-300">⚠ {r.versionWarning}</p>
			{/if}
		{/if}
	{/if}
</div>

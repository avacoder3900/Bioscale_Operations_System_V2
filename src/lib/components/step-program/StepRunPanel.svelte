<script lang="ts">
	/**
	 * Run tab ▸ Step Program panel (STEP-PROGRAM-1 §10), shown instead of the loop
	 * controls when the selected robot's Run Mode is Step Program. Start a checked
	 * program; while it runs, watch it (GET /api/robot-arm/step-runs/:id every
	 * second) and Pause / Resume / Stop it. The runner on the OT-2 drives the run;
	 * this page never paces it.
	 */
	import { deserialize } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import { untrack } from 'svelte';
	import type { StepRunView } from '$lib/server/step-program/service';
	import { STEP_RUN_STATUS_LABEL, isTerminalStepRun, type StepProgramPanelData } from './step-view';

	let { panel, robotId, blocked }: { panel: StepProgramPanelData; robotId: string | null; blocked: boolean } = $props();

	let run = $state<StepRunView | null>(null);
	$effect(() => {
		// A reload brings the robot's active run; a finished one stays on screen until the next start.
		// After a robot switch, a run of another robot is dropped so it never hides this robot's Start Run.
		const a = panel.activeRun;
		const rid = robotId;
		untrack(() => {
			if (a) run = a;
			else if (run && run.robot._id !== rid) run = null;
		});
	});

	let programId = $state('');
	$effect(() => {
		if (!panel.programs.some((p) => p._id === programId)) programId = panel.programs[0]?._id ?? '';
	});
	let tiprackRefilled = $state(false);
	let busy = $state(false);
	let error = $state<string | null>(null);
	let pollError = $state<string | null>(null);

	const active = $derived(!!run && !isTerminalStepRun(run.status));
	const pollId = $derived(run && !isTerminalStepRun(run.status) ? run._id : null);

	$effect(() => {
		const id = pollId;
		if (!id) return;
		let stopped = false;
		let timer: ReturnType<typeof setTimeout> | null = null;
		const tick = async () => {
			try {
				const res = await fetch(`/api/robot-arm/step-runs/${encodeURIComponent(id)}`, { credentials: 'same-origin' });
				const body = await res.json().catch(() => ({}));
				if (stopped) return;
				if (res.ok && body?.run) {
					run = body.run as StepRunView;
					pollError = null;
					if (isTerminalStepRun(run.status)) {
						void invalidateAll();
						return;
					}
				} else pollError = String(body?.error ?? `HTTP ${res.status}`);
			} catch {
				if (!stopped) pollError = 'Cannot Reach BIMS';
			}
			if (!stopped) timer = setTimeout(tick, 1000);
		};
		timer = setTimeout(tick, 1000);
		return () => {
			stopped = true;
			if (timer) clearTimeout(timer);
		};
	});

	async function post(name: string, fields: Record<string, string>): Promise<StepRunView | null> {
		busy = true;
		error = null;
		try {
			const fd = new FormData();
			for (const [k, v] of Object.entries(fields)) fd.set(k, v);
			const res = await fetch(`?/${name}`, { method: 'POST', body: fd, headers: { 'x-sveltekit-action': 'true' } });
			const r = deserialize(await res.text());
			if (r.type === 'success') return ((r.data as { stepRun?: StepRunView } | undefined)?.stepRun ?? null);
			if (r.type === 'failure') error = String((r.data as { error?: string } | undefined)?.error ?? 'Failed');
			else if (r.type === 'error') error = r.error?.message ?? 'Failed';
			else error = 'Unexpected Response';
			return null;
		} catch (e) {
			error = e instanceof Error ? e.message : String(e);
			return null;
		} finally {
			busy = false;
		}
	}

	async function start() {
		if (!programId || busy || active || blocked) return;
		const v = await post('startStepRun', { programId, tiprackRefilled: tiprackRefilled ? 'true' : 'false' });
		if (v) {
			run = v;
			tiprackRefilled = false;
		}
	}

	async function control(action: 'pause' | 'resume' | 'stop') {
		if (!run || busy) return;
		if (action === 'stop' && !confirm('Stop This Step Program Run?')) return;
		const name = action === 'pause' ? 'pauseStepRun' : action === 'resume' ? 'resumeStepRun' : 'stopStepRun';
		const v = await post(name, { runId: run._id });
		if (v) run = v;
	}

	const when = (iso: string | null) => (iso ? new Date(iso).toLocaleTimeString() : '—');
	const link = (v: boolean | null) => (v === null ? '—' : v ? 'Up' : 'Down');
	const linkCls = (v: boolean | null) => (v === null ? '' : v ? 'text-green-300' : 'text-red-300');
	const pending = $derived(run?.control && !run.control.acked ? run.control.action : null);
	// runs.ts RUNNER_SILENT_MS: a runner silent this long gets its run ended in BIMS by another Stop.
	const RUNNER_SILENT_MS = 5 * 60_000;
	const runnerSilent = $derived(!!run && Date.now() - new Date(run.lastEventAt ?? run.startedAt).getTime() > RUNNER_SILENT_MS);
	const CONTROL_SENT: Record<string, string> = { pause: 'Pause Sent', resume: 'Resume Sent', stop: 'Stop Sent' };
	const statusCls = (s: StepRunView['status']) =>
		s === 'completed'
			? 'bg-green-900/30 text-green-300'
			: s === 'failed' || s === 'stopped'
				? 'bg-red-900/30 text-red-300'
				: s === 'paused' || s === 'stopping'
					? 'bg-amber-900/30 text-amber-300'
					: 'bg-[var(--color-tron-cyan)]/20 text-[var(--color-tron-cyan)]';
	const mainBtn = 'rounded border px-4 py-2 text-[length:var(--step-main-button)] font-bold disabled:opacity-40';
</script>

<div class="space-y-3">
	<div class="flex flex-wrap items-center justify-between gap-3">
		<h3 class="text-[length:var(--step-heading)] font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">
			Step Program
			<span class="ml-1 rounded border border-[var(--color-tron-cyan)]/50 px-2 py-0.5 align-middle text-[length:var(--step-badge)] normal-case tracking-normal text-[var(--color-tron-cyan)]">Experimental</span>
		</h3>
		{#if active && run}
			<div class="flex items-center gap-4">
				{#if pending}<span class="text-[length:var(--step-detail)] font-semibold text-amber-300">{CONTROL_SENT[pending]}</span>{/if}
				{#if run.status === 'paused'}
					<button type="button" onclick={() => void control('resume')} disabled={busy || pending === 'resume' || pending === 'stop'}
						class="{mainBtn} border-[var(--color-tron-cyan)] bg-[var(--color-tron-cyan)]/15 text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/25">Resume</button>
				{:else}
					<button type="button" onclick={() => void control('pause')} disabled={busy || run.status === 'queued' || run.status === 'stopping' || pending === 'pause' || pending === 'stop'}
						class="{mainBtn} border-amber-500/60 bg-amber-900/15 text-amber-300 hover:bg-amber-900/25">Pause</button>
				{/if}
				<button type="button" onclick={() => void control('stop')} disabled={busy || ((run.status === 'stopping' || pending === 'stop') && !runnerSilent)}
					class="{mainBtn} border-red-500 bg-red-600 text-white hover:bg-red-500">Stop</button>
			</div>
		{:else}
			<form class="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-x-6 gap-y-3 pl-6" onsubmit={(e) => { e.preventDefault(); void start(); }}>
				<label class="flex items-center gap-3 text-[length:var(--step-field-label)]" style="color: var(--color-tron-text-secondary)">
					Program
					<select bind:value={programId} disabled={busy || panel.programs.length === 0}
						class="max-w-80 rounded border border-[var(--color-tron-border)] bg-black/30 px-2 py-1.5 text-[length:var(--step-field-value)]" style="color: var(--color-tron-text)">
						{#each panel.programs as p (p._id)}
							<option value={p._id}>{p.name} · {p.fluid === 'wax' ? 'Wax' : 'Dry'} · {p.carts} Cart{p.carts === 1 ? '' : 's'}</option>
						{:else}
							<option value="">No Checked Step Program</option>
						{/each}
					</select>
				</label>
				<label class="flex items-center gap-3 text-[length:var(--step-field-label)]" style="color: var(--color-tron-text-secondary)">
					<input type="checkbox" bind:checked={tiprackRefilled} class="rounded border-[var(--color-tron-border)] bg-black/40" />
					Tiprack Refilled
				</label>
				<button type="submit" disabled={busy || !programId || !robotId || blocked || !panel.available}
					class="rounded-lg bg-[var(--color-tron-cyan)] px-5 py-2 text-[length:var(--step-main-button)] font-semibold text-white hover:bg-[var(--color-tron-cyan)]/80 disabled:opacity-40">
					{busy ? 'Starting…' : 'Start Run'}
				</button>
			</form>
		{/if}
	</div>

	{#if error}<p class="rounded border border-red-500/40 bg-red-900/20 p-2 text-[length:var(--step-message)] text-red-300">{error}</p>{/if}
	{#if panel.error}<p class="text-[length:var(--step-message)] text-red-300">{panel.error}</p>{/if}
	{#if !panel.available}<p class="text-[length:var(--step-message)]" style="color: var(--color-tron-text-secondary)">Step Programs Not Available</p>{/if}

	{#if run}
		<div class="rounded border border-[var(--color-tron-border)] bg-black/30 p-3 space-y-3">
			<div class="flex flex-wrap items-center justify-between gap-2 text-[length:var(--step-status)]">
				<span style="color: var(--color-tron-text)">
					<span class="font-semibold">{run.programName}</span>
					· {run.fluid === 'wax' ? 'Wax' : 'Dry'} · {run.carts} Cart{run.carts === 1 ? '' : 's'} · {run.robot.name}
					· {run.startedBy} {when(run.startedAt)}{#if run.endedAt} – {when(run.endedAt)}{/if}
				</span>
				<span class="rounded px-2 py-0.5 text-[length:var(--step-badge)] font-bold uppercase tracking-wider {statusCls(run.status)}">{STEP_RUN_STATUS_LABEL[run.status] ?? run.status}</span>
			</div>

			<div class="grid grid-cols-1 gap-2 sm:grid-cols-2 text-[length:var(--step-tile)]">
				{#each [{ name: 'OT-2', cur: run.current.ot2 }, { name: 'Arm', cur: run.current.arm }] as t (t.name)}
					<div class="rounded border px-2 py-2 {t.cur && active ? 'border-[var(--color-tron-cyan)] bg-[var(--color-tron-cyan)]/10' : 'border-[var(--color-tron-border)]'}">
						<div class="font-semibold" style="color: var(--color-tron-text-secondary)">{t.name}</div>
						<div class="font-semibold" style="color: var(--color-tron-text)">{t.cur?.label ?? '—'}</div>
						{#if t.cur}<div class="font-mono text-[length:var(--step-detail)] opacity-60" style="color: var(--color-tron-text-secondary)">{t.cur.stepId}</div>{/if}
					</div>
				{/each}
			</div>

			<div class="flex flex-wrap gap-x-6 gap-y-1 text-[length:var(--step-detail)]" style="color: var(--color-tron-text-secondary)">
				<span>Arm Link <span class={linkCls(run.links.arm)}>{link(run.links.arm)}</span></span>
				<span>BIMS Link <span class={linkCls(run.links.bims)}>{link(run.links.bims)}</span></span>
				<span>Last Event {when(run.lastEventAt)}</span>
				<span>Events {run.eventCount}</span>
				{#if run.waxRunId}<span>Wax Run <span class="font-mono">…{run.waxRunId.slice(-8)}</span></span>{/if}
				{#if pollError}<span class="text-red-300">{pollError}</span>{/if}
			</div>

			{#if run.error}<p class="text-[length:var(--step-message)] text-red-300">{run.error}</p>{/if}

			{#if run.checkDisagreements}
				<p class="rounded border border-amber-500/50 bg-amber-900/15 px-2 py-1 text-[length:var(--step-message)] font-semibold text-amber-300">⚠ {run.checkDisagreements === 1 ? '1 Cart Check Disagrees' : `${run.checkDisagreements} Cart Checks Disagree`}</p>
			{/if}

			{#if run.cartOutcomes.length}
				{@const piChecks = run.cartOutcomes.some((c) => c.decidedOnPi || c.checkDisagrees)}
				<table class="w-full text-left text-[length:var(--step-table)]">
					<thead style="color: var(--color-tron-text-secondary)"><tr><th class="pr-3 py-1">Cart</th><th class="pr-3">Barcode</th><th class="pr-3">Decision</th><th class={piChecks ? 'pr-3' : ''}>Outcome</th>{#if piChecks}<th>Cart Check</th>{/if}</tr></thead>
					<tbody>
						{#each run.cartOutcomes as c (c.cart)}
							<tr style="color: var(--color-tron-text)">
								<td class="pr-3 py-0.5 font-mono">{c.cart}</td>
								<td class="pr-3 font-mono">{c.barcode ?? '—'}</td>
								<td class="pr-3">{c.decision === 'fill' ? 'Fill' : c.decision === 'skip' ? 'Skip' : '—'}</td>
								<td class="{c.outcome === 'filled' ? 'text-green-300' : c.outcome === 'skipped' ? 'text-red-300' : ''} {piChecks ? 'pr-3' : ''}">{c.outcome === 'filled' ? 'Filled' : c.outcome === 'skipped' ? 'Skipped' : '—'}</td>
								{#if piChecks}
									<td>
										{#if c.checkDisagrees}
											<span class="rounded border border-amber-500/50 bg-amber-900/15 px-1.5 font-semibold text-amber-300" title={c.checkDisagrees.reason ?? ''}>⚠ BIMS Says {c.checkDisagrees.decision === 'fill' ? 'Fill' : 'Skip'}</span>
										{:else if c.decidedOnPi}
											On Pi
										{:else}
											Live
										{/if}
									</td>
								{/if}
							</tr>
						{/each}
					</tbody>
				</table>
			{/if}
		</div>
	{/if}
</div>

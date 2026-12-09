<script lang="ts">
	/**
	 * Run tab ▸ the Step Program run (STEP-PROGRAM-1 §10, reworked 2026-12-07).
	 * The Run card's own controls start it; this shows the run and, while it runs,
	 * Pause / Resume / Grab Tip From / Stop (GET /api/robot-arm/step-runs/:id every second). The
	 * runner on the OT-2 drives the run; this page never paces it. On the lab iMac the floor helper
	 * (localhost:8790, floor-path.ts) carries the status and the controls locally when it answers for this run.
	 */
	import { deserialize } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import { page } from '$app/state';
	import { untrack, type Snippet } from 'svelte';
	import type { StepRunView } from '$lib/server/step-program/service';
	import { STEP_RUN_STATUS_LABEL, isTerminalStepRun, runButtons, type StepProgramPanelData } from './step-view';
	import {
		CLOUD_POLL_FLOOR_MS,
		CLOUD_POLL_MS,
		FLOOR_POLL_WAIT_MS,
		FLOOR_PROBE_TIMEOUT_MS,
		FLOOR_WATCH_IDLE_MS,
		FLOOR_WATCH_MS,
		floorAction,
		floorNewRunId,
		floorCarriesRun,
		floorFetch,
		floorPollQuery,
		floorRunUsable,
		floorUser,
		mapFloorRun,
		sendFloorControl,
		withSentControl,
		type FloorRunResponse
	} from './floor-path';

	// recover: the page's Recover button, shown beside Stop only when something stops answering (2026-12-08).
	// liveRunId: the run the robot's runner says it is on (the page's /api/robot-arm/quiet poll), so every browser shows it.
	let { panel, robotId, recover, liveRunId = null }: { panel: StepProgramPanelData; robotId: string | null; recover?: Snippet; liveRunId?: string | null } = $props();

	// cloudRun: the run as BIMS has it. On the lab iMac the floor helper (floor-path.ts) lays the
	// runner's live state over it and takes the controls; without the helper this is the run shown.
	let cloudRun = $state<StepRunView | null>(null);
	$effect(() => {
		// A reload brings the robot's active run; a finished one stays on screen until the next start.
		// After a robot switch, a run of another robot is dropped so it never hides this robot's Start Run.
		const a = panel.activeRun;
		const rid = robotId;
		untrack(() => {
			if (a) cloudRun = a;
			else if (cloudRun && cloudRun.robot._id !== rid) cloudRun = null;
		});
	});

	// The runner is on a run this browser is not showing (started from another computer): load it from BIMS once.
	let liveTried: string | null = null;
	$effect(() => {
		const id = liveRunId;
		const rid = robotId;
		if (!id || !rid || id === liveTried) return;
		if (untrack(() => cloudRun?._id) === id) return;
		liveTried = id;
		const abort = new AbortController();
		void (async () => {
			try {
				const res = await fetch(`/api/robot-arm/step-runs/${encodeURIComponent(id)}`, { credentials: 'same-origin', signal: abort.signal });
				const body = await res.json().catch(() => ({}));
				if (res.ok && body?.run && (body.run as StepRunView).robot?._id === rid) cloudRun = body.run as StepRunView;
				else liveTried = null;
			} catch {
				liveTried = null;
			}
		})();
		return () => abort.abort();
	});

	let floor = $state<FloorRunResponse | null>(null);
	let floorLive = $state(false);
	const run = $derived(cloudRun && floorLive ? mapFloorRun(cloudRun, floor) : cloudRun);

	let busy = $state(false);
	let error = $state<string | null>(null);
	let pollError = $state<string | null>(null);

	const active = $derived(!!run && !isTerminalStepRun(run.status));
	// BIMS is polled until BIMS has the run ended (the helper may know first).
	const pollId = $derived(cloudRun && !isTerminalStepRun(cloudRun.status) ? cloudRun._id : null);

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
					cloudRun = body.run as StepRunView;
					pollError = null;
					if (isTerminalStepRun(cloudRun.status)) {
						void invalidateAll();
						return;
					}
				} else pollError = String(body?.error ?? `HTTP ${res.status}`);
			} catch {
				if (!stopped) pollError = 'Cannot Reach BIMS';
			}
			// While the helper carries the run, BIMS only fills in what the helper lacks.
			if (!stopped) timer = setTimeout(tick, floorLive ? CLOUD_POLL_FLOOR_MS : CLOUD_POLL_MS);
		};
		timer = setTimeout(tick, CLOUD_POLL_MS);
		return () => {
			stopped = true;
			if (timer) clearTimeout(timer);
		};
	});

	// The floor helper: probe /health; while its runner carries this run, long-poll /run/:id.
	// No helper, another run, or a silent runner: BIMS as always; probed again every 5 s.
	$effect(() => {
		const id = pollId;
		if (!id) return;
		let stopped = false;
		const abort = new AbortController();
		const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
		const drive = async () => {
			while (!stopped) {
				const h = await floorFetch(fetch, '/health', { timeoutMs: FLOOR_PROBE_TIMEOUT_MS, signal: abort.signal });
				if (stopped) return;
				if (h.ok && floorCarriesRun(h.body, id, Date.now())) {
					let last: FloorRunResponse | null = null;
					while (!stopped) {
						const r = await floorFetch(fetch, `/run/${encodeURIComponent(id)}?${floorPollQuery(last)}`, {
							timeoutMs: FLOOR_POLL_WAIT_MS + 5_000,
							signal: abort.signal
						});
						if (stopped) return;
						if (!r.ok || !floorRunUsable(r.body, id)) break;
						last = r.body as FloorRunResponse;
						floor = last;
						floorLive = true;
					}
				}
				floorLive = false;
				floor = null;
				if (!stopped) await pause(5_000);
			}
		};
		void drive();
		return () => {
			stopped = true;
			abort.abort();
			floorLive = false;
			floor = null;
		};
	});

	// No live run on screen: ask the helper whether its runner started one (2026-12-09). On the lab iMac a run
	// started from any computer then shows here with no reload; BIMS confirms it is this robot's run once.
	$effect(() => {
		if (pollId) return;
		const rid = robotId;
		if (!rid) return;
		const shown = untrack(() => cloudRun?._id ?? null);
		let stopped = false;
		let timer: ReturnType<typeof setTimeout> | null = null;
		const abort = new AbortController();
		const tick = async () => {
			const h = await floorFetch(fetch, '/health', { timeoutMs: FLOOR_PROBE_TIMEOUT_MS, signal: abort.signal });
			if (stopped) return;
			const newId = h.ok ? floorNewRunId(h.body, shown, Date.now()) : null;
			if (newId) {
				try {
					const res = await fetch(`/api/robot-arm/step-runs/${encodeURIComponent(newId)}`, { credentials: 'same-origin', signal: abort.signal });
					const body = await res.json().catch(() => ({}));
					if (stopped) return;
					if (res.ok && body?.run && (body.run as StepRunView).robot?._id === rid) {
						cloudRun = body.run as StepRunView;
						return;
					}
				} catch {
					if (stopped) return;
				}
			}
			timer = setTimeout(tick, h.ok ? FLOOR_WATCH_MS : FLOOR_WATCH_IDLE_MS);
		};
		void tick();
		return () => {
			stopped = true;
			abort.abort();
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

	// Grab Tip From (2026-12-08, was Try Again At): the OT-2 missed its tip; the runner picks up at this slot instead and probes again.
	const TIP_WELLS = Array.from({ length: 96 }, (_, i) => `${'ABCDEFGH'[i % 8]}${Math.floor(i / 8) + 1}`);
	let retryWell = $state('A1');
	async function retryTip() {
		if (!run || busy) return;
		if (await viaFloor(floorAction('retryTip', retryWell))) return;
		const v = await post('retryTipStepRun', { runId: run._id, well: retryWell });
		if (v) cloudRun = v;
	}

	async function control(action: 'pause' | 'resume' | 'stop') {
		if (!run || busy) return;
		if (action === 'stop' && !confirm('Stop This Step Program Run?')) return;
		if (await viaFloor(floorAction(action))) return;
		const name = action === 'pause' ? 'pauseStepRun' : action === 'resume' ? 'resumeStepRun' : 'stopStepRun';
		const v = await post(name, { runId: run._id });
		if (v) cloudRun = v;
	}

	/** While the helper carries the run, a control goes to it; true when it took or refused it. No answer: BIMS. */
	async function viaFloor(action: ReturnType<typeof floorAction>): Promise<boolean> {
		const user = floorUser(page.data);
		if (!run || !floorLive || !floor || !user) return false;
		busy = true;
		error = null;
		try {
			const r = await sendFloorControl(fetch, run._id, action, user);
			if (r.result === 'sent') {
				if (floor) floor = withSentControl(floor, r.seq, action, user, Date.now());
				return true;
			}
			if (r.result === 'refused') {
				error = r.error;
				return true;
			}
			floorLive = false;
			return false;
		} finally {
			busy = false;
		}
	}

	const when = (iso: string | null) => (iso ? new Date(iso).toLocaleTimeString() : '—');
	const pending = $derived(run?.control && !run.control.acked ? run.control.action : null);
	// runs.ts RUNNER_SILENT_MS: a runner silent this long gets its run ended in BIMS by another Stop.
	const RUNNER_SILENT_MS = 5 * 60_000;
	const runnerSilent = $derived(!!run && Date.now() - new Date(run.lastEventAt ?? run.startedAt).getTime() > RUNNER_SILENT_MS);
	const CONTROL_SENT: Record<string, string> = { pause: 'Pause Sent', resume: 'Resume Sent', stop: 'Stop Sent' };
	const sentText = (a: string) => (a.startsWith('retryTip:') ? `Grab Tip From ${a.slice(9)} Sent` : (CONTROL_SENT[a] ?? ''));
	const statusCls = (s: StepRunView['status']) =>
		s === 'completed'
			? 'bg-green-900/30 text-green-300'
			: s === 'failed' || s === 'stopped'
				? 'bg-red-900/30 text-red-300'
				: s === 'paused' || s === 'stopping'
					? 'bg-amber-900/30 text-amber-300'
					: 'bg-[var(--color-tron-cyan)]/20 text-[var(--color-tron-cyan)]';
	const mainBtn = 'rounded border px-4 py-2 text-[length:var(--step-main-button)] font-bold disabled:opacity-40';
	// Only the buttons that work right now are shown (2026-12-09): a button that is sent hides until the robot answers.
	const shown = $derived(run ? runButtons(run.status, pending, runnerSilent) : { pause: false, resume: false, grabTip: false, stop: false });
</script>

{#if run}
<div class="space-y-3">
	{#if active}
		<div class="flex flex-wrap items-center justify-between gap-3">
			<h3 class="text-[length:var(--step-heading)] font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">Run</h3>
			<div class="flex items-center gap-4">
				{#if pending}<span class="text-[length:var(--step-detail)] font-semibold text-amber-300">{sentText(pending)}</span>{/if}
				{#if shown.resume}
					<button type="button" onclick={() => void control('resume')} disabled={busy}
						class="{mainBtn} border-[var(--color-tron-cyan)]/60 text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/15">Resume</button>
				{/if}
				{#if shown.pause}
					<button type="button" onclick={() => void control('pause')} disabled={busy}
						class="{mainBtn} border-amber-500/60 bg-amber-900/15 text-amber-300 hover:bg-amber-900/25">Pause</button>
				{/if}
				{#if shown.grabTip}
					<span class="flex items-stretch overflow-hidden rounded border border-[var(--color-tron-cyan)] bg-[var(--color-tron-cyan)]/15">
						<button type="button" onclick={() => void retryTip()} disabled={busy}
							class="px-4 py-2 text-[length:var(--step-main-button)] font-bold text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/15 disabled:opacity-40">Grab Tip From:</button>
						<select bind:value={retryWell} disabled={busy} aria-label="Tip Slot" class="border-0 border-l border-[var(--color-tron-cyan)]/60 bg-[var(--color-tron-cyan)]/10 px-2 py-2 font-mono font-bold text-[length:var(--step-main-button)] text-[var(--color-tron-cyan)] focus:outline-none">
							{#each TIP_WELLS as w (w)}<option value={w}>{w}</option>{/each}
						</select>
					</span>
				{/if}
				{#if shown.stop}
					<button type="button" onclick={() => void control('stop')} disabled={busy}
						class="{mainBtn} border-red-500 bg-red-600 text-white hover:bg-red-500">Stop</button>
				{/if}
				{@render recover?.()}
			</div>
		</div>
	{/if}

	{#if error}<p class="rounded border border-red-500/40 bg-red-900/20 p-2 text-[length:var(--step-message)] text-red-300">{error}</p>{/if}

	<div class="rounded border border-[var(--color-tron-border)] bg-black/30 p-3 space-y-3">
		<div class="flex flex-wrap items-center justify-between gap-2 text-[length:var(--step-status)]">
			<span style="color: var(--color-tron-text)">
				<span class="font-semibold">{run.carts} Cart{run.carts === 1 ? '' : 's'}</span>
				· {run.robot.name} · {run.startedBy} {when(run.startedAt)}{#if run.endedAt} – {when(run.endedAt)}{/if}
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
			{#if pollError && !floorLive}<span class="text-red-300">{pollError}</span>{/if}
		</div>

		{#if run.status === 'paused' && run.pauseReason && run.pauseReason !== 'Operator Pause'}
			<p class="rounded border border-yellow-500/60 bg-yellow-900/20 px-2 py-1 text-[length:var(--step-message)] font-semibold text-yellow-200">⚠ {run.pauseReason}</p>
		{/if}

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
</div>
{/if}

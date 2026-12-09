<script lang="ts">
	import { enhance } from '$app/forms';
	import { goto, invalidateAll } from '$app/navigation';
	import { onMount } from 'svelte';
	import {
		expandProgram,
		valueStats,
		LASER_STALE_MS,
		type Axis,
		type LaserReading,
		type MetroStatus,
		type PathPoint
	} from '$lib/metrology';

	let { data, form } = $props();

	type Board = { online: boolean; status: MetroStatus | null; supported: boolean | null; error: string | null };
	type Source = 'laser' | 'typed' | 'none';
	type Measured = { idx: number; label: string; x: number; y: number; actualX: number | null; actualY: number | null; value: number | null; source?: Source; mA?: number | null; sd?: number | null; n?: number | null; note?: string };
	type LogLine = { at: number; level: 'info' | 'warn' | 'error'; msg: string };

	const tool = $derived(data.tool);
	const api = $derived(tool ? `/api/metrology/${tool._id}` : '');

	let xBoard = $state<Board | null>(null);
	let yBoard = $state<Board | null>(null);
	let motionBusy = $state(false);
	let message = $state<string | null>(null);
	let problem = $state<string | null>(null);

	const linked = $derived(!!xBoard?.status?.link && xBoard?.status?.role === 'master');
	const yDirect = $derived(!linked && yBoard?.status?.role === 'follower');
	const xAxis = $derived(xBoard?.status?.x ?? null);
	const yAxis = $derived(linked ? (xBoard?.status?.y ?? null) : (yBoard?.status?.y ?? null));

	const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
	const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

	//  ---- event log ----

	let log = $state<LogLine[]>([]);
	function note(msg: string, level: LogLine['level'] = 'info') {
		log = [...log.slice(-499), { at: Date.now(), level, msg }];
	}

	//  ---- tool ----

	async function readBoards(which: 'x' | 'y' | 'both') {
		const r = await fetch(`${api}?board=${which}`);
		if (!r.ok) return null;
		const j = await r.json();
		if (j.x) xBoard = j.x;
		if (j.y) yBoard = j.y;
		return j as { x?: Board; y?: Board };
	}

	async function post(body: Record<string, unknown>) {
		const r = await fetch(api, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
		const j = await r.json().catch(() => ({}));
		if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
		return j;
	}

	async function postRun(path: string, body: Record<string, unknown>) {
		const r = await fetch(`${api}/runs${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
		const j = await r.json().catch(() => ({}));
		if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
		return j;
	}

	async function waitDone(board: 'x' | 'y', seq: number, timeoutMs = 90000): Promise<MetroStatus> {
		const t0 = Date.now();
		while (Date.now() - t0 < timeoutMs) {
			const j = await readBoards(board);
			const st = j?.[board]?.status;
			if (st && st.done >= seq && !st.busy) {
				if (st.err) throw new Error(st.errText ?? `Error ${st.err}`);
				return st;
			}
			await sleep(300);
		}
		throw new Error('Timed out waiting for the board');
	}

	function describe(body: Record<string, unknown>) {
		if (body.op === 'xy') return `Move X ${body.x} Y ${body.y} um`;
		if (body.op === 'home') return `Home ${String(body.axis).toUpperCase()}`;
		if (body.op === 'jog' || body.op === 'move') return `${body.op === 'jog' ? 'Jog' : 'Move'} ${String(body.axis).toUpperCase()} ${body.um} um`;
		return String(body.op);
	}

	/** One motion, waited to the end, with what was sent and what came back in the event log. */
	async function motion(body: Record<string, unknown>): Promise<MetroStatus | null> {
		const direct = yDirect && body.axis === 'y';
		const t0 = Date.now();
		try {
			const r = await post({ action: 'motion', ...body, direct });
			const st = r.seq > 0 ? await waitDone(r.board, r.seq) : null;
			note(`${describe(body)} · Done In ${((Date.now() - t0) / 1000).toFixed(1)} s${st ? ` · X ${st.x?.pos ?? '—'} Y ${st.y?.pos ?? '—'}` : ''}`);
			return st;
		} catch (e) {
			note(`${describe(body)} · ${errText(e)}`, 'error');
			throw e;
		}
	}

	async function guarded(fn: () => Promise<unknown>, done?: string) {
		if (motionBusy) return;
		motionBusy = true;
		problem = null;
		message = null;
		try {
			await fn();
			if (done) message = done;
		} catch (e) {
			problem = errText(e);
		} finally {
			motionBusy = false;
		}
	}

	let stopRequested = false;
	async function stopAll() {
		stopRequested = true;
		typedResolve?.(null);
		note('Stop Pressed', 'warn');
		try {
			await post({ action: 'motion', op: 'stop' });
			message = 'Stop sent';
		} catch (e) {
			problem = errText(e);
		}
	}

	async function connect() {
		await guarded(async () => {
			const r = await post({ action: 'connect' });
			const st = await waitDone('x', r.seq, 30000);
			if (!st.link) throw new Error('X board did not link to the Y board');
			const s = await post({ action: 'settings' });
			if (!s.ok) throw new Error(`Linked, but settings failed: ${s.problems.join('; ')}`);
			await readBoards('both');
			note(`Linked To ${st.peer}`);
		}, 'Linked');
	}

	let jogStep = $state(1000);
	let goX = $state(1000);
	let goY = $state(1000);

	//  ---- laser ----

	let laser = $state<LaserReading | null>(null);
	let laserAgeMs = $state<number | null>(null);
	let laserServerNow = 0;

	async function readLaser(arm = true): Promise<LaserReading | null> {
		const r = await fetch(`${api}/laser${arm ? '?arm=1' : ''}`);
		if (!r.ok) return null;
		const j = await r.json();
		laser = j.reading;
		laserServerNow = Date.parse(j.serverNow);
		laserAgeMs = j.reading ? laserServerNow - Date.parse(j.reading.at) : null;
		return j.reading;
	}

	const laserState = $derived.by(() => {
		if (!laser || laserAgeMs === null) return 'none';
		if (laserAgeMs > LASER_STALE_MS) return 'stale';
		return laser.fault ? 'fault' : 'live';
	});
	const laserUnit = $derived(tool?.laser?.mmAt4mA != null && tool?.laser?.mmAt20mA != null ? 'mm' : 'mA');
	const laserValue = (r: LaserReading | null) => (!r ? null : laserUnit === 'mm' ? r.mm : r.mA);
	const laserSd = (r: LaserReading | null) => (!r ? null : laserUnit === 'mm' ? r.sdMm : r.sdMa);

	/** A burst taken wholly after now: wait for a reading stamped later than the server clock at the call. */
	async function captureLaser(timeoutMs = 15000): Promise<LaserReading> {
		await readLaser();
		const after = laserServerNow + 500;
		const t0 = Date.now();
		while (Date.now() - t0 < timeoutMs) {
			await sleep(250);
			const r = await readLaser();
			if (r && Date.parse(r.at) >= after) return r;
		}
		throw new Error('No laser reading arrived');
	}

	onMount(() => {
		if (!tool) return;
		let alive = true;
		(async () => {
			while (alive) {
				if (!motionBusy && document.visibilityState === 'visible') await readBoards(linked ? 'x' : 'both').catch(() => null);
				await sleep(2500);
			}
		})();
		(async () => {
			while (alive) {
				if (!capturing && document.visibilityState === 'visible') await readLaser().catch(() => null);
				await sleep(1000);
			}
		})();
		return () => {
			alive = false;
		};
	});

	//  ---- test ----

	type Program = (typeof data.programs)[number];
	let programId = $state('');
	const program = $derived<Program | null>(data.programs.find((p: Program) => p._id === programId) ?? null);
	const programPath = $derived(program ? expandProgram(program) : []);
	let partLabel = $state('');
	let runNotes = $state('');
	let source = $state<Source>('laser');
	let homeFirst = $state(true);

	let activeRun = $state<{ _id: string; path: PathPoint[]; readingUnit: string; programName: string; partLabel: string } | null>(null);
	let runIndex = $state(0);
	let measured = $state<Measured[]>([]);
	let capturing = $state(false);

	let awaitingTyped = $state(false);
	let typed = $state('');
	let typedInput = $state<HTMLInputElement | null>(null);
	let typedResolve: ((v: number | null | 'skip') => void) | null = null;

	function waitForTyped(): Promise<number | null | 'skip'> {
		awaitingTyped = true;
		typed = '';
		setTimeout(() => typedInput?.focus(), 0);
		return new Promise((res) => (typedResolve = res));
	}
	function submitTyped(skip = false) {
		const r = typedResolve;
		typedResolve = null;
		awaitingTyped = false;
		if (!r) return;
		if (skip) return r('skip');
		const n = typed.trim() === '' ? null : Number(typed);
		r(n !== null && Number.isFinite(n) ? n : null);
	}

	async function startTest() {
		const p = program;
		if (!p) return;
		stopRequested = false;
		measured = [];
		runIndex = 0;
		log = [];
		shown = null;
		await guarded(async () => {
			const j = await postRun('', { kind: 'program', programId: p._id, partLabel, notes: runNotes, readingSource: source });
			activeRun = j.run;
			note(`Test Started · ${p.name} Rev ${p.revision} · ${j.run.path.length} Points · Part ${partLabel || '—'} · Reading ${source}`);
			const settle = p.settleMs ?? tool.calibration?.settleMs ?? 300;
			let status: 'completed' | 'aborted' | 'failed' = 'completed';
			let err = '';
			try {
				if (homeFirst) {
					await motion({ op: 'home', axis: 'y' });
					await motion({ op: 'home', axis: 'x' });
				}
				for (const [i, pt] of (j.run.path as PathPoint[]).entries()) {
					if (stopRequested) {
						status = 'aborted';
						break;
					}
					runIndex = i;
					const st = await motion({ op: 'xy', x: pt.x, y: pt.y });
					await sleep(settle);
					const row: Measured = { idx: measured.length, label: pt.label, x: pt.x, y: pt.y, actualX: st?.x?.pos ?? null, actualY: st?.y?.pos ?? null, value: null, source, note: '' };
					if (source === 'laser') {
						capturing = true;
						try {
							const r = await captureLaser();
							row.mA = r.mA;
							row.n = r.n;
							row.sd = laserSd(r);
							if (r.fault) {
								row.note = 'Laser Fault';
								note(`${pt.label} · Laser Fault At ${r.mA.toFixed(2)} mA`, 'warn');
							} else {
								row.value = laserValue(r);
								note(`${pt.label} · ${row.value?.toFixed(4)} ${j.run.readingUnit} · ${r.mA.toFixed(3)} mA · n ${r.n}`);
							}
						} finally {
							capturing = false;
						}
					} else if (source === 'typed') {
						const v = await waitForTyped();
						if (stopRequested) {
							status = 'aborted';
							break;
						}
						if (v === 'skip') {
							note(`${pt.label} · Skipped`, 'warn');
							continue;
						}
						row.value = v;
						note(`${pt.label} · ${v ?? '—'} ${j.run.readingUnit}`);
					}
					await postRun(`/${j.run._id}`, { action: 'point', ...row });
					measured = [...measured, row];
				}
			} catch (e) {
				status = 'failed';
				err = errText(e);
				throw e;
			} finally {
				awaitingTyped = false;
				note(`Test ${status}${err ? ` · ${err}` : ''}`, status === 'completed' ? 'info' : 'warn');
				await postRun(`/${j.run._id}`, { action: 'finish', status, error: err, result: valueStats(measured.map((m) => m.value)), log }).catch(() => null);
				const id = j.run._id;
				activeRun = null;
				await invalidateAll();
				await viewRun(id);
			}
		}, 'Test complete');
	}

	//  ---- results ----

	let shown = $state<any | null>(null);
	async function viewRun(id: string) {
		const r = await fetch(`${api}/runs/${id}`);
		shown = r.ok ? (await r.json()).run : null;
	}

	const mapPath = $derived<PathPoint[]>(activeRun?.path ?? shown?.path ?? programPath);
	const mapPoints = $derived<Measured[]>(activeRun ? measured : (shown?.points ?? []));
	const mapUnit = $derived(activeRun?.readingUnit ?? shown?.readingUnit ?? '');
	const stats = $derived(valueStats(mapPoints.map((m) => m.value)));

	const W = 520;
	const H = 380;
	const PAD = 34;
	const box = $derived.by(() => {
		const pts = [...mapPath, ...mapPoints];
		if (!pts.length) return null;
		const xs = pts.map((p) => p.x);
		const ys = pts.map((p) => p.y);
		const x0 = Math.min(...xs);
		const y0 = Math.min(...ys);
		const sx = Math.max(Math.max(...xs) - x0, 1);
		const sy = Math.max(Math.max(...ys) - y0, 1);
		const k = Math.min((W - 2 * PAD) / sx, (H - 2 * PAD) / sy);
		return { x0, y0, sx, sy, k };
	});
	const px = (x: number) => (box ? PAD + (x - box.x0) * box.k : 0);
	const py = (y: number) => (box ? H - PAD - (y - box.y0) * box.k : 0);
	const dot = $derived(box ? Math.max(4, Math.min(14, (Math.min(W, H) - 2 * PAD) / (Math.sqrt(mapPath.length || 1) * 2.6))) : 6);
	function heat(v: number | null) {
		if (v === null || !stats) return 'transparent';
		const t = stats.range > 0 ? (v - stats.min) / stats.range : 0.5;
		return `hsl(${240 - 240 * t} 85% 55%)`;
	}

	const fmt = (d: string | null) => (d ? new Date(d).toLocaleString() : '—');
	const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour12: false });
	const mm = (um: number | null | undefined) => (typeof um === 'number' ? (um / 1000).toFixed(3) : '—');
	const val = (v: number | null | undefined, d = 4) => (typeof v === 'number' ? v.toFixed(d) : '—');
	const btn = 'min-h-[40px] rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] px-3 py-2 text-sm text-[var(--color-tron-text)] hover:border-[var(--color-tron-cyan)]/60 disabled:opacity-40';
	const btnPrimary = 'min-h-[40px] rounded-lg border border-[var(--color-tron-cyan)]/50 bg-[var(--color-tron-cyan)]/20 px-3 py-2 text-sm font-medium text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/30 disabled:opacity-40';
	const card = 'rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] p-4';
	const label = 'mb-1 block text-xs text-[var(--color-tron-text-secondary)]';
	const h4 = 'text-sm font-semibold text-[var(--color-tron-text)]';
	const laserTone = $derived(laserState === 'live' ? 'text-emerald-400' : laserState === 'fault' ? 'text-red-300' : 'text-amber-400');
	const laserWord = $derived({ live: 'Live', fault: '⚠ Fault', stale: 'Stale', none: 'No Reader' }[laserState]);
</script>

{#snippet axisRow(axis: Axis, a: typeof xAxis)}
	<div class="flex flex-wrap items-center gap-2">
		<span class="w-6 text-sm font-semibold text-[var(--color-tron-text)]">{axis.toUpperCase()}</span>
		<span class="w-24 font-mono text-lg text-[var(--color-tron-cyan)]">{mm(a?.pos)}</span>
		<span class="inline-block h-3 w-3 rounded-full {a?.limit ? 'bg-amber-400' : 'bg-[var(--color-tron-border)]'}" title="Limit Switch"></span>
		<span class="w-20 text-xs text-[var(--color-tron-text-secondary)]">{a ? (a.homed ? 'Homed' : 'Not Homed') : 'No Status'}</span>
		<button class={btn} disabled={motionBusy || !a} onclick={() => guarded(() => motion({ op: 'home', axis }))}>Home</button>
		<button class={btn} disabled={motionBusy || !a?.homed} onclick={() => guarded(() => motion({ op: 'jog', axis, um: -jogStep }))}>−</button>
		<button class={btn} disabled={motionBusy || !a?.homed} onclick={() => guarded(() => motion({ op: 'jog', axis, um: jogStep }))}>+</button>
	</div>
{/snippet}

{#if !tool}
	<div class={card}>
		<p class="text-sm text-[var(--color-tron-text-secondary)]">No Metrology Tools</p>
		<a href="/equipment/metrology" class="{btnPrimary} mt-3 inline-block">Add A Metrology Tool</a>
	</div>
{:else}
	<div class="space-y-4">
		<div class="sticky top-0 z-10 flex flex-wrap items-center gap-4 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg,#0b0f14)] p-3">
			{#if data.tools.length > 1}
				<select class="tron-input" value={tool._id} disabled={!!activeRun} onchange={(e) => goto(`?tool=${e.currentTarget.value}`)} aria-label="Tool">
					{#each data.tools as t (t._id)}<option value={t._id}>{t.name}</option>{/each}
				</select>
			{:else}
				<h2 class="text-lg font-semibold text-[var(--color-tron-text)]">{tool.name}</h2>
			{/if}
			<span class="text-xs {linked ? 'text-emerald-400' : 'text-amber-400'}">{linked ? `Linked To ${xBoard?.status?.peer}` : 'Not Linked'}</span>
			<span class="font-mono text-sm text-[var(--color-tron-text)]">X {mm(xAxis?.pos)} · Y {mm(yAxis?.pos)} mm</span>
			<span class="font-mono text-sm {laserTone}">Laser {laserState === 'live' ? `${val(laserValue(laser))} ${laserUnit}` : laserWord}</span>
			{#if motionBusy}<span class="text-xs text-[var(--color-tron-cyan)]">{capturing ? 'Reading…' : 'Moving…'}</span>{/if}
			<button class="ml-auto min-h-[44px] rounded-lg bg-red-600 px-5 py-2 text-sm font-bold text-white hover:bg-red-500" onclick={stopAll}>Stop</button>
		</div>

		{#if problem}<div class="rounded border border-red-500/30 bg-red-900/20 px-4 py-2 text-sm text-red-300">{problem}</div>{/if}
		{#if message}<div class="rounded border border-emerald-500/30 bg-emerald-900/20 px-4 py-2 text-sm text-emerald-300">{message}</div>{/if}
		{#if form?.error}<div class="rounded border border-red-500/30 bg-red-900/20 px-4 py-2 text-sm text-red-300">{form.error}</div>{/if}
		{#if form?.message}<div class="rounded border border-emerald-500/30 bg-emerald-900/20 px-4 py-2 text-sm text-emerald-300">{form.message}</div>{/if}

		<div class="grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
			<!-- left: what to run, and the tool -->
			<div class="space-y-4">
				<div class="{card} space-y-3">
					<h4 class={h4}>Test</h4>
					{#if activeRun}
						<div class="font-mono text-sm text-[var(--color-tron-cyan)]">
							{activeRun.programName} · Point {Math.min(runIndex + 1, activeRun.path.length)} Of {activeRun.path.length} · {activeRun.path[runIndex]?.label}
						</div>
						<div class="h-2 overflow-hidden rounded bg-[var(--color-tron-border)]">
							<div class="h-full bg-[var(--color-tron-cyan)] transition-all" style="width: {(measured.length / activeRun.path.length) * 100}%"></div>
						</div>
						{#if awaitingTyped}
							<div class="flex flex-wrap items-end gap-2">
								<label><span class={label}>Reading ({activeRun.readingUnit})</span>
									<input bind:this={typedInput} type="number" step="any" class="tron-input w-36" bind:value={typed} onkeydown={(e) => e.key === 'Enter' && submitTyped()} /></label>
								<button class={btnPrimary} onclick={() => submitTyped()}>Record & Next</button>
								<button class={btn} onclick={() => submitTyped(true)}>Skip Point</button>
							</div>
						{/if}
						<button class={btn} onclick={stopAll}>Abort Test</button>
					{:else}
						<div class="grid gap-3 sm:grid-cols-2">
							<label><span class={label}>Program</span>
								<select class="tron-input w-full" bind:value={programId}>
									<option value="">Select Program</option>
									{#each data.programs as p (p._id)}<option value={p._id}>{p.name}{p.surface ? ` · ${p.surface}` : ''}</option>{/each}
								</select></label>
							<label><span class={label}>Part Serial</span><input class="tron-input w-full" bind:value={partLabel} /></label>
							<label><span class={label}>Reading</span>
								<select class="tron-input w-full" bind:value={source}>
									<option value="laser">Laser</option>
									<option value="typed">Typed</option>
									<option value="none">Motion Only</option>
								</select></label>
							<label><span class={label}>Notes</span><input class="tron-input w-full" bind:value={runNotes} /></label>
						</div>
						<div class="flex flex-wrap items-center gap-3">
							<button class={btnPrimary} disabled={motionBusy || !linked || !program || (source === 'laser' && laserState !== 'live')} onclick={startTest}>Start Test</button>
							<label class="flex items-center gap-2 text-xs text-[var(--color-tron-text-secondary)]"><input type="checkbox" bind:checked={homeFirst} /> Home Both Axes First</label>
							{#if program}<span class="text-xs text-[var(--color-tron-text-secondary)]">{programPath.length} Points · Rev {program.revision}</span>{/if}
							<a class="ml-auto text-xs text-[var(--color-tron-cyan)]" href="/equipment/metrology/{tool._id}">Programs & Calibration</a>
						</div>
					{/if}
				</div>

				<div class="{card} space-y-3">
					<div class="flex flex-wrap items-center gap-2">
						<h4 class="{h4} mr-auto">Motion</h4>
						<button class={btnPrimary} disabled={motionBusy || !!activeRun} onclick={connect}>{linked ? 'Reconnect' : 'Connect X And Y'}</button>
						<button class={btn} disabled={motionBusy || !!activeRun} onclick={() => guarded(() => post({ action: 'motion', op: 'sleep' }), 'Motors off')}>Motors Off</button>
					</div>
					<div class="grid gap-1 text-xs text-[var(--color-tron-text-secondary)] sm:grid-cols-2">
						{#each [{ name: 'X Board', b: xBoard }, { name: 'Y Board', b: yBoard }] as row (row.name)}
							<div>
								{row.name} · {row.b ? (row.b.online ? 'Online' : 'Offline') : 'Checking'}{#if row.b?.status} · v{row.b.status.firmware} · {row.b.status.role}{/if}
								{#if row.b?.supported === false}<span class="text-amber-400"> · ⚠ Not On Metrology Firmware</span>{/if}
								{#if row.b?.status?.errText}<span class="text-red-300"> · {row.b.status.errText}</span>{/if}
								{#if row.b?.error}<span class="text-red-300"> · {row.b.error}</span>{/if}
							</div>
						{/each}
					</div>
					{#if !activeRun}
						<div class="flex flex-wrap items-center gap-2">
							<span class="text-xs text-[var(--color-tron-text-secondary)]">Jog Step</span>
							{#each [50, 100, 500, 1000, 5000] as s (s)}
								<button class="rounded px-2 py-1 text-xs {jogStep === s ? 'bg-[var(--color-tron-cyan)]/30 text-[var(--color-tron-cyan)]' : 'text-[var(--color-tron-text-secondary)]'}" onclick={() => (jogStep = s)}>{s >= 1000 ? `${s / 1000} mm` : `${s} um`}</button>
							{/each}
						</div>
						{@render axisRow('x', xAxis)}
						{@render axisRow('y', yAxis)}
						<div class="flex flex-wrap items-end gap-2">
							<label><span class={label}>X (um)</span><input type="number" step="50" class="tron-input w-28" bind:value={goX} /></label>
							<label><span class={label}>Y (um)</span><input type="number" step="50" class="tron-input w-28" bind:value={goY} /></label>
							<button class={btn} disabled={motionBusy || !linked || !xAxis?.homed || !yAxis?.homed} onclick={() => guarded(() => motion({ op: 'xy', x: goX, y: goY }))}>Go To</button>
						</div>
					{/if}
				</div>

				<div class="{card} space-y-3">
					<div class="flex flex-wrap items-baseline gap-3">
						<h4 class="{h4} mr-auto">Laser</h4>
						<span class="text-xs {laserTone}">{laserWord}</span>
					</div>
					<div class="flex flex-wrap items-baseline gap-x-6 gap-y-1 font-mono">
						<span class="text-2xl text-[var(--color-tron-cyan)]">{val(laserValue(laser))} <span class="text-sm">{laserUnit}</span></span>
						<span class="text-sm text-[var(--color-tron-text)]">{val(laser?.mA, 3)} mA</span>
						<span class="text-xs text-[var(--color-tron-text-secondary)]">SD {val(laserSd(laser))} {laserUnit} · n {laser?.n ?? '—'} · {laserAgeMs === null ? '—' : `${(laserAgeMs / 1000).toFixed(1)} s Ago`}</span>
					</div>
					{#if !activeRun}
						<form method="POST" action="?/saveLaser" use:enhance class="flex flex-wrap items-end gap-3">
							<input type="hidden" name="toolId" value={tool._id} />
							<label><span class={label}>Distance At 4 mA (mm)</span><input name="mmAt4mA" type="number" step="any" class="tron-input w-32" value={tool.laser?.mmAt4mA ?? ''} /></label>
							<label><span class={label}>Distance At 20 mA (mm)</span><input name="mmAt20mA" type="number" step="any" class="tron-input w-32" value={tool.laser?.mmAt20mA ?? ''} /></label>
							<label><span class={label}>Samples Per Reading</span><input name="samples" type="number" min="1" max="500" class="tron-input w-24" value={tool.laser?.samples ?? 20} /></label>
							<button type="submit" class={btn}>Save Laser Settings</button>
						</form>
						<div class="flex flex-wrap items-center gap-3">
							<form method="POST" action="?/zeroLaser" use:enhance>
								<input type="hidden" name="toolId" value={tool._id} />
								<button type="submit" class={btn} disabled={laserState !== 'live' || laserUnit !== 'mm'}>Zero Here</button>
							</form>
							<form method="POST" action="?/zeroLaser" use:enhance>
								<input type="hidden" name="toolId" value={tool._id} /><input type="hidden" name="clear" value="1" />
								<button type="submit" class={btn} disabled={!tool.laser?.zeroMm}>Clear Zero</button>
							</form>
							<span class="font-mono text-xs text-[var(--color-tron-text-secondary)]">Zero {val(tool.laser?.zeroMm ?? 0, 3)} mm</span>
						</div>
					{/if}
				</div>
			</div>

			<!-- right: what was measured -->
			<div class="space-y-4">
				<div class="{card} space-y-3">
					<div class="flex flex-wrap items-baseline gap-3">
						<h4 class="{h4} mr-auto">
							{#if activeRun}Live Map{:else if shown}{shown.programName || 'Manual'} · {shown.partLabel || '—'} · {fmt(shown.startedAt)}{:else}Path Preview{/if}
						</h4>
						{#if shown && !activeRun}
							<a class="text-xs text-[var(--color-tron-cyan)]" href="{api}/runs/{shown._id}?format=csv">CSV</a>
							<button class="text-xs text-[var(--color-tron-text-secondary)]" onclick={() => (shown = null)}>Close</button>
						{/if}
					</div>
					{#if box}
						<svg viewBox="0 0 {W} {H}" class="w-full rounded bg-black/30" role="img" aria-label="Measured Points By Position">
							{#each mapPath as p, i (i)}
								<circle cx={px(p.x)} cy={py(p.y)} r={dot} fill="none" stroke="var(--color-tron-border)" stroke-width="1" />
							{/each}
							{#each mapPoints as p (p.idx)}
								<circle cx={px(p.x)} cy={py(p.y)} r={dot} fill={heat(p.value)} stroke={p.value === null ? '#f59e0b' : 'none'} stroke-width="2">
									<title>{p.label} · X {mm(p.x)} Y {mm(p.y)} mm · {val(p.value)} {mapUnit}</title>
								</circle>
							{/each}
							{#if activeRun && activeRun.path[runIndex]}
								<circle cx={px(activeRun.path[runIndex].x)} cy={py(activeRun.path[runIndex].y)} r={dot + 4} fill="none" stroke="var(--color-tron-cyan)" stroke-width="2" />
							{/if}
							{#if xAxis && yAxis}
								<path d="M {px(xAxis.pos) - 9} {py(yAxis.pos)} h 18 M {px(xAxis.pos)} {py(yAxis.pos) - 9} v 18" stroke="white" stroke-width="1.5" />
							{/if}
							<text x={PAD} y={H - 10} fill="currentColor" class="text-[var(--color-tron-text-secondary)]" font-size="11">X {mm(box.x0)} → {mm(box.x0 + box.sx)} mm</text>
							<text x={W - PAD} y={H - 10} text-anchor="end" fill="currentColor" class="text-[var(--color-tron-text-secondary)]" font-size="11">Y {mm(box.y0)} ↑ {mm(box.y0 + box.sy)} mm</text>
						</svg>
						{#if stats}
							<div class="flex items-center gap-2 font-mono text-xs text-[var(--color-tron-text-secondary)]">
								<span>{val(stats.min)}</span>
								<span class="h-2 flex-1 rounded" style="background: linear-gradient(to right, hsl(240 85% 55%), hsl(120 85% 55%), hsl(0 85% 55%))"></span>
								<span>{val(stats.max)} {mapUnit}</span>
							</div>
							<div class="grid grid-cols-3 gap-2 sm:grid-cols-6">
								{#each [['Points', String(stats.n)], ['Min', val(stats.min)], ['Max', val(stats.max)], ['Range', val(stats.range)], ['Mean', val(stats.mean)], ['SD', val(stats.sd)]] as [k, v] (k)}
									<div class="rounded border border-[var(--color-tron-border)] px-2 py-1">
										<div class="text-[10px] text-[var(--color-tron-text-secondary)]">{k}</div>
										<div class="font-mono text-sm text-[var(--color-tron-text)]">{v}</div>
									</div>
								{/each}
							</div>
						{/if}
					{:else}
						<p class="text-sm text-[var(--color-tron-text-secondary)]">Select A Program</p>
					{/if}
					{#if shown?.error && !activeRun}<div class="text-xs text-red-300">{shown.error}</div>{/if}
				</div>

				{#if mapPoints.length}
					<div class="{card} max-h-72 overflow-auto">
						<table class="w-full text-xs">
							<thead><tr class="text-left text-[var(--color-tron-text-secondary)]"><th>#</th><th>Label</th><th>X (mm)</th><th>Y (mm)</th><th>Actual X</th><th>Actual Y</th><th>Reading ({mapUnit})</th><th>SD</th><th>mA</th><th>Note</th></tr></thead>
							<tbody>
								{#each [...mapPoints].reverse() as p (p.idx)}
									<tr class="font-mono text-[var(--color-tron-text)]"><td>{p.idx + 1}</td><td>{p.label}</td><td>{mm(p.x)}</td><td>{mm(p.y)}</td><td>{mm(p.actualX)}</td><td>{mm(p.actualY)}</td><td>{val(p.value)}</td><td>{val(p.sd)}</td><td>{val(p.mA, 3)}</td><td class={p.note ? 'text-amber-400' : ''}>{p.note ?? ''}</td></tr>
								{/each}
							</tbody>
						</table>
					</div>
				{/if}

				<div class="{card} space-y-2">
					<h4 class={h4}>Event Log</h4>
					<div class="max-h-56 overflow-auto font-mono text-xs">
						{#each [...(activeRun || log.length ? log : (shown?.log ?? []).map((l: any) => ({ ...l, at: Date.parse(l.at) })))].reverse() as l, i (i)}
							<div class={l.level === 'error' ? 'text-red-300' : l.level === 'warn' ? 'text-amber-400' : 'text-[var(--color-tron-text-secondary)]'}>{clock(l.at)} · {l.msg}</div>
						{:else}
							<div class="text-[var(--color-tron-text-secondary)]">No Events</div>
						{/each}
					</div>
				</div>
			</div>
		</div>

		<div class="{card} overflow-x-auto">
			<h4 class={h4}>Recent Tests</h4>
			<table class="mt-2 w-full text-sm">
				<thead>
					<tr class="text-left text-xs text-[var(--color-tron-text-secondary)]">
						<th class="py-2">Started</th><th>Program</th><th>Part</th><th>Reading</th><th>Status</th><th>Points</th><th>Min</th><th>Max</th><th>Range</th><th>By</th><th></th>
					</tr>
				</thead>
				<tbody>
					{#each data.runs as r (r._id)}
						<tr class="border-t border-[var(--color-tron-border)] text-[var(--color-tron-text)]">
							<td class="py-2">{fmt(r.startedAt)}</td>
							<td>{r.programName || 'Manual'}{r.programRevision ? ` (Rev ${r.programRevision})` : ''}</td>
							<td>{r.partLabel || '—'}</td>
							<td class="capitalize">{r.readingSource ?? 'typed'}</td>
							<td class="capitalize {r.status === 'completed' ? 'text-emerald-400' : r.status === 'running' ? 'text-[var(--color-tron-cyan)]' : 'text-amber-400'}">{r.status}</td>
							<td>{r.pointCount}{r.pathCount ? ` / ${r.pathCount}` : ''}</td>
							<td class="font-mono">{val(r.min, 3)}</td>
							<td class="font-mono">{val(r.max, 3)}</td>
							<td class="font-mono">{typeof r.min === 'number' && typeof r.max === 'number' ? `${(r.max - r.min).toFixed(3)} ${r.readingUnit}` : '—'}</td>
							<td>{r.startedBy?.username ?? '—'}</td>
							<td class="flex gap-3 py-2">
								<button class="text-xs text-[var(--color-tron-cyan)]" disabled={!!activeRun} onclick={() => { log = []; viewRun(r._id); }}>View</button>
								<a class="text-xs text-[var(--color-tron-cyan)]" href="{api}/runs/{r._id}?format=csv">CSV</a>
							</td>
						</tr>
					{:else}
						<tr><td colspan="11" class="py-3 text-sm text-[var(--color-tron-text-secondary)]">No Tests</td></tr>
					{/each}
				</tbody>
			</table>
		</div>
	</div>
{/if}

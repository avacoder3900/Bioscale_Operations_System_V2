<script lang="ts">
	import { enhance } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import { onMount } from 'svelte';
	import { expandProgram, type Axis, type MetroStatus, type PathPoint } from '$lib/metrology';

	let { data, form } = $props();

	const api = $derived(`/api/metrology/${data.tool._id}`);
	type Board = { online: boolean; status: MetroStatus | null; supported: boolean | null; error: string | null };

	let tab = $state<'setup' | 'programs' | 'manual' | 'runs'>('setup');
	let xBoard = $state<Board | null>(null);
	let yBoard = $state<Board | null>(null);
	let motionBusy = $state(false);
	let message = $state<string | null>(null);
	let problem = $state<string | null>(null);

	const linked = $derived(!!xBoard?.status?.link && xBoard?.status?.role === 'master');
	/** Not linked but the Y board is a follower: drive Y on its own board. */
	const yDirect = $derived(!linked && yBoard?.status?.role === 'follower');
	const xAxis = $derived(xBoard?.status?.x ?? null);
	const yAxis = $derived(linked ? (xBoard?.status?.y ?? null) : (yBoard?.status?.y ?? null));

	const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

	/** Wait until the board reports `seq` done. Resolves to the final status; throws on a board error. */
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

	/** One motion, waited to the end. */
	async function motion(body: Record<string, unknown>): Promise<MetroStatus | null> {
		const direct = yDirect && body.axis === 'y';
		const r = await post({ action: 'motion', ...body, direct });
		if (r.seq > 0) return waitDone(r.board, r.seq);
		return null;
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
			problem = e instanceof Error ? e.message : String(e);
		} finally {
			motionBusy = false;
		}
	}

	async function stopAll() {
		stopRequested = true;
		readingResolve?.(null);
		try {
			await post({ action: 'motion', op: 'stop' });
			message = 'Stop sent';
		} catch (e) {
			problem = e instanceof Error ? e.message : String(e);
		}
	}

	onMount(() => {
		let alive = true;
		(async () => {
			while (alive) {
				if (!motionBusy && document.visibilityState === 'visible') {
					await readBoards(tab === 'setup' || !linked ? 'both' : 'x').catch(() => null);
				}
				await sleep(2500);
			}
		})();
		return () => {
			alive = false;
		};
	});

	//  ---- setup ----

	async function connect() {
		await guarded(async () => {
			const r = await post({ action: 'connect' });
			const st = await waitDone('x', r.seq, 30000);
			if (!st.link) throw new Error('X board did not link to the Y board');
			const s = await post({ action: 'settings' });
			if (!s.ok) throw new Error(`Linked, but settings failed: ${s.problems.join('; ')}`);
			await readBoards('both');
		}, 'Linked');
	}

	async function disconnect() {
		await guarded(async () => {
			await post({ action: 'disconnect' });
			await readBoards('both');
		}, 'Disconnected');
	}

	async function pushSettings() {
		await guarded(async () => {
			const s = await post({ action: 'settings' });
			if (!s.ok) throw new Error(s.problems.join('; '));
		}, 'Settings sent to the tool');
	}

	let jogStep = $state(1000);
	let goTo = $state<Record<Axis, number>>({ x: 0, y: 0 });

	// limit switch repeatability
	let limitAxis = $state<Axis>('x');
	let limitCycles = $state(5);
	let limitDistance = $state(10000);
	let limitResults = $state<{ cycle: number; expected: number; measured: number; lost: number }[]>([]);

	async function limitTest() {
		limitResults = [];
		stopRequested = false;
		await guarded(async () => {
			const axis = limitAxis;
			const run = (await (await fetch(`${api}/runs`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ kind: 'calibration', notes: `Limit switch repeatability ${axis.toUpperCase()}: ${limitCycles} cycles from ${limitDistance} um` })
			})).json()).run;
			if (!run) throw new Error('Could not start the calibration run');
			let status: 'completed' | 'aborted' | 'failed' = 'completed';
			let err = '';
			try {
				await motion({ op: 'home', axis });
				for (let i = 1; i <= limitCycles; i++) {
					if (stopRequested) {
						status = 'aborted';
						break;
					}
					await motion({ op: 'move', axis, um: limitDistance });
					const st = await motion({ op: 'home', axis });
					const a = st?.[axis] ?? (linked ? null : yBoard?.status?.y);
					if (!a) throw new Error('No axis status after homing');
					const row = { cycle: i, expected: a.homeExpected, measured: a.homeMeasured, lost: a.homeMeasured - a.homeExpected };
					limitResults = [...limitResults, row];
					await fetch(`${api}/runs/${run._id}`, {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify({ action: 'point', label: `Cycle ${i}`, x: axis === 'x' ? limitDistance : 0, y: axis === 'y' ? limitDistance : 0, value: row.lost, note: `expected ${row.expected} measured ${row.measured}` })
					});
				}
			} catch (e) {
				status = 'failed';
				err = e instanceof Error ? e.message : String(e);
				throw e;
			} finally {
				const lost = limitResults.map((r) => r.lost);
				const mean = lost.length ? lost.reduce((s, v) => s + v, 0) / lost.length : null;
				const sd = lost.length > 1 && mean !== null ? Math.sqrt(lost.reduce((s, v) => s + (v - mean) ** 2, 0) / (lost.length - 1)) : null;
				await fetch(`${api}/runs/${run._id}`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ action: 'finish', status, error: err, result: { test: 'limit_repeatability', axis, cycles: lost.length, distanceUm: limitDistance, meanLostUm: mean, sdLostUm: sd, maxAbsLostUm: lost.length ? Math.max(...lost.map(Math.abs)) : null } })
				});
				await invalidateAll();
			}
		}, 'Limit switch test done');
	}

	const limitSummary = $derived.by(() => {
		const lost = limitResults.map((r) => r.lost);
		if (!lost.length) return null;
		const mean = lost.reduce((s, v) => s + v, 0) / lost.length;
		return { mean, maxAbs: Math.max(...lost.map(Math.abs)) };
	});

	// distance calibration: move a commanded distance, enter what the gauge measured
	let calAxis = $state<Axis>('x');
	let calCommanded = $state(20000);
	let calMeasured = $state<number | null>(null);
	let calMoved = $state(false);
	const calScale = $derived.by(() => {
		if (!calMoved || !calMeasured || !calCommanded) return null;
		const old = data.tool.calibration?.[calAxis]?.scale ?? 1;
		return (calMeasured * old) / calCommanded;
	});

	async function calMove() {
		calMoved = false;
		calMeasured = null;
		await guarded(async () => {
			await motion({ op: 'jog', axis: calAxis, um: calCommanded });
			calMoved = true;
		}, 'Moved; enter the measured distance');
	}

	//  ---- programs ----

	type Program = (typeof data.programs)[number];
	let editing = $state<Partial<Program> & { pointsText?: string } | null>(null);

	function newProgram() {
		editing = { kind: 'grid', name: '', surface: '', description: '', grid: { x0: 1000, x1: 10000, dx: 1000, y0: 1000, y1: 10000, dy: 1000 }, readingMode: 'prompt', readingUnit: 'um', settleMs: null, pointsText: '' };
	}

	function editProgram(p: Program) {
		editing = { ...p, grid: { ...p.grid }, pointsText: (p.points ?? []).map((pt: PathPoint) => `${pt.label}, ${pt.x}, ${pt.y}`).join('\n') };
	}

	const editingCount = $derived.by(() => {
		if (!editing) return 0;
		if (editing.kind === 'grid') return expandProgram({ kind: 'grid', grid: editing.grid as any }).length;
		return (editing.pointsText ?? '').split('\n').filter((l) => l.trim() && !l.trim().startsWith('#')).length;
	});

	// program run
	let runProgram = $state<Program | null>(null);
	let partLabel = $state('');
	let runNotes = $state('');
	let activeRun = $state<{ _id: string; path: PathPoint[]; readingUnit: string } | null>(null);
	let runIndex = $state(0);
	let runLog = $state<{ label: string; x: number; y: number; value: number | null }[]>([]);
	let awaitingReading = $state(false);
	let reading = $state<string>('');
	let stopRequested = false;
	let readingResolve: ((v: number | null | 'skip') => void) | null = null;
	let readingInput = $state<HTMLInputElement | null>(null);

	function waitForReading(): Promise<number | null | 'skip'> {
		awaitingReading = true;
		reading = '';
		setTimeout(() => readingInput?.focus(), 0);
		return new Promise((res) => (readingResolve = res));
	}

	function submitReading(skip = false) {
		const r = readingResolve;
		readingResolve = null;
		awaitingReading = false;
		if (!r) return;
		if (skip) return r('skip');
		const n = reading.trim() === '' ? null : Number(reading);
		r(n !== null && Number.isFinite(n) ? n : null);
	}

	async function startProgramRun(p: Program) {
		stopRequested = false;
		runLog = [];
		runIndex = 0;
		await guarded(async () => {
			const res = await fetch(`${api}/runs`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ kind: 'program', programId: p._id, partLabel, notes: runNotes })
			});
			const j = await res.json();
			if (!res.ok) throw new Error(j.error);
			activeRun = j.run;
			const settle = p.settleMs ?? data.tool.calibration?.settleMs ?? 300;
			let status: 'completed' | 'aborted' | 'failed' = 'completed';
			let err = '';
			try {
				await motion({ op: 'home', axis: 'y' });
				await motion({ op: 'home', axis: 'x' });
				for (const [i, pt] of j.run.path.entries() as IterableIterator<[number, PathPoint]>) {
					if (stopRequested) {
						status = 'aborted';
						break;
					}
					runIndex = i;
					const st = await motion({ op: 'xy', x: pt.x, y: pt.y });
					await sleep(settle);
					let value: number | null = null;
					if (p.readingMode === 'prompt') {
						const v = await waitForReading();
						if (stopRequested) {
							status = 'aborted';
							break;
						}
						if (v === 'skip') continue;
						value = v;
					}
					const pr = await fetch(`${api}/runs/${j.run._id}`, {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify({ action: 'point', label: pt.label, x: pt.x, y: pt.y, actualX: st?.x?.pos ?? null, actualY: st?.y?.pos ?? null, value })
					});
					if (!pr.ok) throw new Error((await pr.json()).error ?? 'Could not save the point');
					runLog = [...runLog, { label: pt.label, x: pt.x, y: pt.y, value }];
				}
			} catch (e) {
				status = 'failed';
				err = e instanceof Error ? e.message : String(e);
				throw e;
			} finally {
				awaitingReading = false;
				await fetch(`${api}/runs/${j.run._id}`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ action: 'finish', status, error: err })
				});
				activeRun = null;
				await invalidateAll();
			}
		}, 'Run complete');
	}

	//  ---- manual ----

	let manualRun = $state<{ _id: string } | null>(null);
	let manualPart = $state('');
	let manualSurface = $state('');
	let pointLabel = $state('');
	let pointValue = $state('');
	let pointNote = $state('');
	let manualPoints = $state<{ label: string; x: number; y: number; value: number | null; note: string }[]>([]);
	let saveAsName = $state('');

	async function startManual() {
		problem = null;
		const res = await fetch(`${api}/runs`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ kind: 'manual', partLabel: manualPart, surface: manualSurface })
		});
		const j = await res.json();
		if (!res.ok) return void (problem = j.error);
		manualRun = j.run;
		manualPoints = [];
	}

	async function recordPoint() {
		if (!manualRun) return;
		problem = null;
		await readBoards(linked ? 'x' : 'both');
		const x = xAxis?.pos;
		const y = yAxis?.pos;
		if (typeof x !== 'number' || typeof y !== 'number') return void (problem = 'No position from the tool');
		if (!xAxis?.homed || !yAxis?.homed) return void (problem = 'Home both axes before recording');
		const v = pointValue.trim() === '' ? null : Number(pointValue);
		const label = pointLabel.trim() || `P${manualPoints.length + 1}`;
		const res = await fetch(`${api}/runs/${manualRun._id}`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ action: 'point', label, x, y, actualX: x, actualY: y, value: v !== null && Number.isFinite(v) ? v : null, note: pointNote })
		});
		const r = await res.json();
		if (!res.ok) return void (problem = r.error);
		manualPoints = [...manualPoints, { label, x, y, value: v, note: pointNote }];
		pointLabel = '';
		pointValue = '';
		pointNote = '';
	}

	async function endManual() {
		if (!manualRun) return;
		await fetch(`${api}/runs/${manualRun._id}`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ action: 'finish', status: 'completed' })
		});
		saveAsName = '';
		await invalidateAll();
		manualRunDone = manualRun._id;
		manualRun = null;
	}
	let manualRunDone = $state<string | null>(null);

	//  ---- runs ----

	let openRun = $state<any | null>(null);
	async function viewRun(id: string) {
		const r = await fetch(`${api}/runs/${id}`);
		openRun = r.ok ? (await r.json()).run : null;
	}

	const fmt = (d: string | null) => (d ? new Date(d).toLocaleString() : '—');
	const mm = (um: number | null | undefined) => (typeof um === 'number' ? (um / 1000).toFixed(3) : '—');
	const btn = 'min-h-[40px] rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] px-3 py-2 text-sm text-[var(--color-tron-text)] hover:border-[var(--color-tron-cyan)]/60 disabled:opacity-40';
	const btnPrimary = 'min-h-[40px] rounded-lg border border-[var(--color-tron-cyan)]/50 bg-[var(--color-tron-cyan)]/20 px-3 py-2 text-sm font-medium text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/30 disabled:opacity-40';
	const card = 'rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] p-4';
	const label = 'mb-1 block text-xs text-[var(--color-tron-text-secondary)]';
</script>

{#snippet axisPanel(axis: Axis, a: typeof xAxis)}
	<div class={card}>
		<div class="flex items-center justify-between">
			<h4 class="text-sm font-semibold text-[var(--color-tron-text)]">{axis.toUpperCase()} Axis</h4>
			<span class="flex items-center gap-2 text-xs text-[var(--color-tron-text-secondary)]">
				<span class="inline-block h-3 w-3 rounded-full {a?.limit ? 'bg-amber-400' : 'bg-[var(--color-tron-border)]'}"></span>
				Limit {a?.limit ? 'Closed' : 'Open'}
			</span>
		</div>
		<div class="mt-2 font-mono text-2xl text-[var(--color-tron-cyan)]">{mm(a?.pos)} <span class="text-sm">mm</span></div>
		<div class="text-xs text-[var(--color-tron-text-secondary)]">
			{a ? (a.homed ? 'Homed' : 'Not Homed') : 'No Status'}{a?.moving ? ' · Moving' : ''} · Max {mm(a?.travelMax)} mm
		</div>
		<div class="mt-3 flex flex-wrap gap-2">
			<button class={btn} disabled={motionBusy || !a} onclick={() => guarded(() => motion({ op: 'home', axis }), `${axis.toUpperCase()} homed`)}>Home</button>
			<button class={btn} disabled={motionBusy || !a?.homed} onclick={() => guarded(() => motion({ op: 'jog', axis, um: -jogStep }))}>− {jogStep / 1000} mm</button>
			<button class={btn} disabled={motionBusy || !a?.homed} onclick={() => guarded(() => motion({ op: 'jog', axis, um: jogStep }))}>+ {jogStep / 1000} mm</button>
		</div>
		<div class="mt-3 flex gap-2">
			<input type="number" class="tron-input w-32" bind:value={goTo[axis]} step="50" aria-label="{axis.toUpperCase()} Target (um)" />
			<button class={btn} disabled={motionBusy || !a?.homed} onclick={() => guarded(() => motion({ op: 'move', axis, um: goTo[axis] }))}>Go To (um)</button>
		</div>
	</div>
{/snippet}

{#snippet jogBar()}
	<div class="flex flex-wrap items-center gap-2">
		<span class="text-xs text-[var(--color-tron-text-secondary)]">Jog Step</span>
		{#each [50, 100, 500, 1000, 5000] as s (s)}
			<button class="rounded px-2 py-1 text-xs {jogStep === s ? 'bg-[var(--color-tron-cyan)]/30 text-[var(--color-tron-cyan)]' : 'text-[var(--color-tron-text-secondary)]'}" onclick={() => (jogStep = s)}>{s >= 1000 ? `${s / 1000} mm` : `${s} um`}</button>
		{/each}
	</div>
{/snippet}

<div class="space-y-4">
	<a href="/equipment/metrology" class="text-sm text-[var(--color-tron-text-secondary)] hover:text-[var(--color-tron-cyan)]">← Metrology Tools</a>

	<div class="sticky top-0 z-10 flex flex-wrap items-center gap-4 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg,#0b0f14)] p-3">
		<h2 class="text-lg font-semibold text-[var(--color-tron-text)]">{data.tool.name}</h2>
		<span class="text-xs {linked ? 'text-emerald-400' : 'text-amber-400'}">{linked ? `Linked To ${xBoard?.status?.peer}` : 'Not Linked'}</span>
		<span class="font-mono text-sm text-[var(--color-tron-text)]">X {mm(xAxis?.pos)} · Y {mm(yAxis?.pos)} mm</span>
		{#if motionBusy}<span class="text-xs text-[var(--color-tron-cyan)]">Moving…</span>{/if}
		<button class="ml-auto min-h-[44px] rounded-lg bg-red-600 px-5 py-2 text-sm font-bold text-white hover:bg-red-500" onclick={stopAll}>Stop</button>
	</div>

	{#if problem}<div class="rounded border border-red-500/30 bg-red-900/20 px-4 py-2 text-sm text-red-300">{problem}</div>{/if}
	{#if message}<div class="rounded border border-emerald-500/30 bg-emerald-900/20 px-4 py-2 text-sm text-emerald-300">{message}</div>{/if}
	{#if form?.error}<div class="rounded border border-red-500/30 bg-red-900/20 px-4 py-2 text-sm text-red-300">{form.error}</div>{/if}
	{#if form?.message}<div class="rounded border border-emerald-500/30 bg-emerald-900/20 px-4 py-2 text-sm text-emerald-300">{form.message}</div>{/if}

	<div class="flex gap-4 border-b border-[var(--color-tron-border)]">
		{#each [['setup', 'Setup & Calibrate'], ['programs', 'Test Programs'], ['manual', 'Manual Jog & Record'], ['runs', 'Run History']] as [key, title] (key)}
			<button
				class="border-b-2 px-4 py-3 text-sm font-medium {tab === key ? 'border-[var(--color-tron-cyan)] text-[var(--color-tron-cyan)]' : 'border-transparent text-[var(--color-tron-text-secondary)]'}"
				onclick={() => (tab = key as typeof tab)}>{title}</button
			>
		{/each}
	</div>

	{#if tab === 'setup'}
		<div class="grid gap-4 md:grid-cols-2">
			{#each [{ name: 'X Board', b: xBoard, dev: data.tool.xDevice }, { name: 'Y Board', b: yBoard, dev: data.tool.yDevice }] as row (row.name)}
				<div class={card}>
					<h4 class="text-sm font-semibold text-[var(--color-tron-text)]">{row.name}</h4>
					<div class="mt-2 space-y-1 text-xs text-[var(--color-tron-text-secondary)]">
						<div>{row.dev?.label || '—'} · <span class="font-mono">{row.dev?.deviceId}</span></div>
						<div>
							{row.b ? (row.b.online ? 'Online' : 'Offline') : 'Checking'}
							{#if row.b?.status} · Firmware v{row.b.status.firmware} · Role {row.b.status.role}{/if}
							{#if row.b?.supported === false} · ⚠ Not On Metrology Firmware{/if}
						</div>
						{#if row.b?.error}<div class="text-red-300">{row.b.error}</div>{/if}
					</div>
				</div>
			{/each}
		</div>

		<div class="flex flex-wrap gap-2">
			<button class={btnPrimary} disabled={motionBusy} onclick={connect}>{linked ? 'Reconnect' : 'Connect X And Y'}</button>
			<button class={btn} disabled={motionBusy} onclick={disconnect}>Disconnect</button>
			<button class={btn} disabled={motionBusy || !linked} onclick={pushSettings}>Send Settings To Tool</button>
			<button class={btn} disabled={motionBusy || !linked} onclick={() => guarded(() => motion({ op: 'pos' }))}>Refresh Y</button>
			<button class={btn} disabled={motionBusy} onclick={() => guarded(() => post({ action: 'motion', op: 'sleep' }), 'Motors off')}>Motors Off</button>
		</div>

		{@render jogBar()}
		<div class="grid gap-4 md:grid-cols-2">
			{@render axisPanel('x', xAxis)}
			{@render axisPanel('y', yAxis)}
		</div>

		<div class="grid gap-4 lg:grid-cols-2">
			<div class={card}>
				<h4 class="text-sm font-semibold text-[var(--color-tron-text)]">Limit Switch Repeatability</h4>
				<div class="mt-3 flex flex-wrap items-end gap-3">
					<label><span class={label}>Axis</span>
						<select class="tron-input" bind:value={limitAxis}><option value="x">X</option><option value="y">Y</option></select></label>
					<label><span class={label}>Cycles</span><input type="number" min="1" max="50" class="tron-input w-20" bind:value={limitCycles} /></label>
					<label><span class={label}>Distance (um)</span><input type="number" step="50" class="tron-input w-28" bind:value={limitDistance} /></label>
					<button class={btnPrimary} disabled={motionBusy} onclick={limitTest}>Run Test</button>
				</div>
				{#if limitResults.length}
					<table class="mt-3 w-full text-xs">
						<thead><tr class="text-left text-[var(--color-tron-text-secondary)]"><th>Cycle</th><th>Expected (um)</th><th>Measured (um)</th><th>Lost (um)</th></tr></thead>
						<tbody>
							{#each limitResults as r (r.cycle)}
								<tr class="font-mono text-[var(--color-tron-text)]"><td>{r.cycle}</td><td>{r.expected}</td><td>{r.measured}</td><td class={Math.abs(r.lost) > 100 ? 'text-amber-400' : ''}>{r.lost}</td></tr>
							{/each}
						</tbody>
					</table>
					{#if limitSummary}<div class="mt-2 text-xs text-[var(--color-tron-text-secondary)]">Mean Lost {limitSummary.mean.toFixed(0)} um · Worst {limitSummary.maxAbs} um</div>{/if}
				{/if}
			</div>

			<div class={card}>
				<h4 class="text-sm font-semibold text-[var(--color-tron-text)]">Distance Calibration</h4>
				<div class="mt-3 flex flex-wrap items-end gap-3">
					<label><span class={label}>Axis</span>
						<select class="tron-input" bind:value={calAxis} onchange={() => (calMoved = false)}><option value="x">X</option><option value="y">Y</option></select></label>
					<label><span class={label}>Commanded (um)</span><input type="number" step="50" class="tron-input w-28" bind:value={calCommanded} /></label>
					<button class={btnPrimary} disabled={motionBusy} onclick={calMove}>Move</button>
				</div>
				{#if calMoved}
					<form method="POST" action="?/saveScale" use:enhance class="mt-3 flex flex-wrap items-end gap-3">
						<input type="hidden" name="axis" value={calAxis} />
						<label><span class={label}>Measured (um)</span><input type="number" step="any" class="tron-input w-28" bind:value={calMeasured} /></label>
						{#if calScale}
							<input type="hidden" name="scale" value={calScale} />
							<input type="hidden" name="note" value="commanded {calCommanded} um, measured {calMeasured} um" />
							<span class="font-mono text-sm text-[var(--color-tron-text)]">Scale {calScale.toFixed(5)}</span>
							<button class={btnPrimary} type="submit">Save Scale</button>
						{/if}
					</form>
				{/if}
				<div class="mt-3 text-xs text-[var(--color-tron-text-secondary)]">
					X Scale {(data.tool.calibration?.x?.scale ?? 1).toFixed(5)} · Y Scale {(data.tool.calibration?.y?.scale ?? 1).toFixed(5)}
				</div>
			</div>
		</div>

		<form method="POST" action="?/saveCalibration" use:enhance class={card}>
			<h4 class="text-sm font-semibold text-[var(--color-tron-text)]">Tool Settings</h4>
			<div class="mt-3 grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
				<label><span class={label}>X Max Travel (um)</span><input name="xTravelMaxUm" type="number" class="tron-input w-full" value={data.tool.calibration?.x?.travelMaxUm} /></label>
				<label><span class={label}>Y Max Travel (um)</span><input name="yTravelMaxUm" type="number" class="tron-input w-full" value={data.tool.calibration?.y?.travelMaxUm} /></label>
				<label><span class={label}>X Scale</span><input name="xScale" type="number" step="any" class="tron-input w-full" value={data.tool.calibration?.x?.scale} /></label>
				<label><span class={label}>Y Scale</span><input name="yScale" type="number" step="any" class="tron-input w-full" value={data.tool.calibration?.y?.scale} /></label>
				<label><span class={label}>Step Delay (us)</span><input name="stepDelayUs" type="number" class="tron-input w-full" value={data.tool.calibration?.stepDelayUs} /></label>
				<label><span class={label}>Settle (ms)</span><input name="settleMs" type="number" class="tron-input w-full" value={data.tool.calibration?.settleMs} /></label>
			</div>
			<button type="submit" class="{btnPrimary} mt-3">Save Settings</button>
		</form>
	{/if}

	{#if tab === 'programs'}
		{#if activeRun}
			<div class="{card} space-y-3 border-[var(--color-tron-cyan)]/50">
				<h4 class="text-sm font-semibold text-[var(--color-tron-cyan)]">Running {runProgram?.name} · Point {runIndex + 1} Of {activeRun.path.length}</h4>
				<div class="font-mono text-sm text-[var(--color-tron-text)]">{activeRun.path[runIndex]?.label} · X {mm(activeRun.path[runIndex]?.x)} · Y {mm(activeRun.path[runIndex]?.y)} mm</div>
				{#if awaitingReading}
					<div class="flex flex-wrap items-end gap-2">
						<label><span class={label}>Reading ({activeRun.readingUnit})</span>
							<input bind:this={readingInput} type="number" step="any" class="tron-input w-36" bind:value={reading} onkeydown={(e) => e.key === 'Enter' && submitReading()} /></label>
						<button class={btnPrimary} onclick={() => submitReading()}>Record & Next</button>
						<button class={btn} onclick={() => submitReading(true)}>Skip Point</button>
					</div>
				{/if}
				<button class={btn} onclick={stopAll}>Abort Run</button>
				{#if runLog.length}
					<div class="max-h-48 overflow-auto text-xs">
						{#each runLog as r, i (i)}<div class="font-mono text-[var(--color-tron-text-secondary)]">{r.label} · {mm(r.x)}, {mm(r.y)} · {r.value ?? '—'}</div>{/each}
					</div>
				{/if}
			</div>
		{/if}

		<div class="flex justify-end"><button class={btnPrimary} disabled={motionBusy} onclick={newProgram}>+ New Program</button></div>

		{#if editing}
			<form method="POST" action="?/saveProgram" use:enhance={() => async ({ result, update }) => { if (result.type === 'success') editing = null; await update(); }} class="{card} space-y-3">
				<h4 class="text-sm font-semibold text-[var(--color-tron-cyan)]">{editing._id ? 'Edit Program' : 'New Program'}</h4>
				<input type="hidden" name="programId" value={editing._id ?? ''} />
				<div class="grid gap-3 sm:grid-cols-3">
					<label><span class={label}>Name</span><input name="name" class="tron-input w-full" bind:value={editing.name} required /></label>
					<label><span class={label}>Surface / Part</span><input name="surface" class="tron-input w-full" bind:value={editing.surface} /></label>
					<label><span class={label}>Path Type</span>
						<select name="kind" class="tron-input w-full" bind:value={editing.kind}><option value="grid">Grid</option><option value="points">Point List</option></select></label>
				</div>
				<label class="block"><span class={label}>Description</span><input name="description" class="tron-input w-full" bind:value={editing.description} /></label>
				{#if editing.kind === 'grid' && editing.grid}
					<div class="grid gap-3 sm:grid-cols-6">
						{#each [['x0', 'X Start (um)'], ['x1', 'X End (um)'], ['dx', 'X Step (um)'], ['y0', 'Y Start (um)'], ['y1', 'Y End (um)'], ['dy', 'Y Step (um)']] as [k, t] (k)}
							<label><span class={label}>{t}</span><input name={k} type="number" step="50" class="tron-input w-full" bind:value={(editing.grid as any)[k]} /></label>
						{/each}
					</div>
				{:else}
					<label class="block"><span class={label}>Points (Label, X um, Y um)</span>
						<textarea name="points" rows="8" class="tron-input w-full font-mono text-xs" bind:value={editing.pointsText}></textarea></label>
				{/if}
				<div class="grid gap-3 sm:grid-cols-3">
					<label><span class={label}>Settle (ms)</span><input name="settleMs" type="number" class="tron-input w-full" placeholder="Tool Default" value={editing.settleMs ?? ''} /></label>
					<label><span class={label}>At Each Point</span>
						<select name="readingMode" class="tron-input w-full" bind:value={editing.readingMode}><option value="prompt">Enter Reading</option><option value="dwell">Pause Only</option></select></label>
					<label><span class={label}>Reading Unit</span><input name="readingUnit" class="tron-input w-full" bind:value={editing.readingUnit} /></label>
				</div>
				<div class="flex items-center gap-3">
					<button type="submit" class={btnPrimary}>Save Program</button>
					<button type="button" class={btn} onclick={() => (editing = null)}>Cancel</button>
					<span class="text-xs text-[var(--color-tron-text-secondary)]">{editingCount} Points</span>
				</div>
			</form>
		{/if}

		{#if data.programs.length === 0}
			<p class="text-sm text-[var(--color-tron-text-secondary)]">No Test Programs</p>
		{/if}
		<div class="space-y-3">
			{#each data.programs as p (p._id)}
				<div class={card}>
					<div class="flex flex-wrap items-center gap-3">
						<div class="mr-auto">
							<div class="font-medium text-[var(--color-tron-text)]">{p.name}</div>
							<div class="text-xs text-[var(--color-tron-text-secondary)]">
								{p.surface || '—'} · {p.kind === 'grid' ? 'Grid' : 'Point List'} · {expandProgram(p).length} Points · Rev {p.revision}
							</div>
						</div>
						<button class={btn} disabled={motionBusy} onclick={() => editProgram(p)}>Edit</button>
						<form method="POST" action="?/archiveProgram" use:enhance><input type="hidden" name="programId" value={p._id} /><button class={btn} disabled={motionBusy}>Archive</button></form>
						<button class={btnPrimary} disabled={motionBusy || !linked} onclick={() => (runProgram = runProgram?._id === p._id ? null : p)}>Run</button>
					</div>
					{#if runProgram?._id === p._id && !activeRun}
						<div class="mt-3 flex flex-wrap items-end gap-3">
							<label><span class={label}>Part Label</span><input class="tron-input w-48" bind:value={partLabel} /></label>
							<label><span class={label}>Notes</span><input class="tron-input w-64" bind:value={runNotes} /></label>
							<button class={btnPrimary} disabled={motionBusy || !linked} onclick={() => startProgramRun(p)}>Start Run</button>
						</div>
					{/if}
				</div>
			{/each}
		</div>
	{/if}

	{#if tab === 'manual'}
		{@render jogBar()}
		<div class="grid gap-4 md:grid-cols-2">
			{@render axisPanel('x', xAxis)}
			{@render axisPanel('y', yAxis)}
		</div>

		{#if !manualRun}
			<div class="{card} flex flex-wrap items-end gap-3">
				<label><span class={label}>Part Label</span><input class="tron-input w-48" bind:value={manualPart} /></label>
				<label><span class={label}>Surface</span><input class="tron-input w-48" bind:value={manualSurface} /></label>
				<button class={btnPrimary} onclick={startManual}>Start Recording Session</button>
			</div>
			{#if manualRunDone}
				<form method="POST" action="?/programFromRun" use:enhance class="{card} flex flex-wrap items-end gap-3">
					<input type="hidden" name="runId" value={manualRunDone} />
					<label><span class={label}>Program Name</span><input name="name" class="tron-input w-64" bind:value={saveAsName} required /></label>
					<button class={btnPrimary} type="submit">Save Recorded Points As Program</button>
				</form>
			{/if}
		{:else}
			<div class="{card} space-y-3">
				<div class="flex flex-wrap items-end gap-3">
					<label><span class={label}>Point Label</span><input class="tron-input w-36" bind:value={pointLabel} placeholder="P{manualPoints.length + 1}" /></label>
					<label><span class={label}>Reading</span><input type="number" step="any" class="tron-input w-32" bind:value={pointValue} onkeydown={(e) => e.key === 'Enter' && recordPoint()} /></label>
					<label><span class={label}>Note</span><input class="tron-input w-48" bind:value={pointNote} /></label>
					<button class={btnPrimary} disabled={motionBusy} onclick={recordPoint}>Record Point</button>
					<button class={btn} onclick={endManual}>End Session</button>
				</div>
				<table class="w-full text-xs">
					<thead><tr class="text-left text-[var(--color-tron-text-secondary)]"><th>Label</th><th>X (mm)</th><th>Y (mm)</th><th>Reading</th><th>Note</th></tr></thead>
					<tbody>
						{#each manualPoints as p, i (i)}
							<tr class="font-mono text-[var(--color-tron-text)]"><td>{p.label}</td><td>{mm(p.x)}</td><td>{mm(p.y)}</td><td>{p.value ?? '—'}</td><td>{p.note}</td></tr>
						{/each}
					</tbody>
				</table>
			</div>
		{/if}
	{/if}

	{#if tab === 'runs'}
		<div class="overflow-x-auto">
			<table class="w-full text-sm">
				<thead>
					<tr class="text-left text-xs text-[var(--color-tron-text-secondary)]">
						<th class="py-2">Started</th><th>Type</th><th>Program</th><th>Part</th><th>Status</th><th>Points</th><th>By</th><th></th>
					</tr>
				</thead>
				<tbody>
					{#each data.runs as r (r._id)}
						<tr class="border-t border-[var(--color-tron-border)] text-[var(--color-tron-text)]">
							<td class="py-2">{fmt(r.startedAt)}</td>
							<td class="capitalize">{r.kind}</td>
							<td>{r.programName || '—'}{r.programRevision ? ` (Rev ${r.programRevision})` : ''}</td>
							<td>{r.partLabel || '—'}</td>
							<td class={r.status === 'completed' ? 'text-emerald-400' : r.status === 'running' ? 'text-[var(--color-tron-cyan)]' : 'text-amber-400'}>{r.status}</td>
							<td>{r.pointCount}</td>
							<td>{r.startedBy?.username ?? '—'}</td>
							<td class="flex gap-2 py-2">
								<button class="text-xs text-[var(--color-tron-cyan)]" onclick={() => viewRun(r._id)}>View</button>
								<a class="text-xs text-[var(--color-tron-cyan)]" href="{api}/runs/{r._id}?format=csv">CSV</a>
							</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>

		{#if openRun}
			<div class="{card} space-y-3">
				<div class="flex items-center justify-between">
					<h4 class="text-sm font-semibold text-[var(--color-tron-text)]">{openRun.programName || openRun.kind} · {openRun.partLabel || openRun._id}</h4>
					<button class="text-xs text-[var(--color-tron-text-secondary)]" onclick={() => (openRun = null)}>Close</button>
				</div>
				{#if openRun.error}<div class="text-xs text-red-300">{openRun.error}</div>{/if}
				{#if openRun.result}<pre class="overflow-auto text-xs text-[var(--color-tron-text-secondary)]">{JSON.stringify(openRun.result, null, 2)}</pre>{/if}
				<table class="w-full text-xs">
					<thead><tr class="text-left text-[var(--color-tron-text-secondary)]"><th>#</th><th>Label</th><th>X (mm)</th><th>Y (mm)</th><th>Actual X</th><th>Actual Y</th><th>Reading ({openRun.readingUnit})</th><th>Note</th></tr></thead>
					<tbody>
						{#each openRun.points as p (p.idx)}
							<tr class="font-mono text-[var(--color-tron-text)]"><td>{p.idx + 1}</td><td>{p.label}</td><td>{mm(p.x)}</td><td>{mm(p.y)}</td><td>{mm(p.actualX)}</td><td>{mm(p.actualY)}</td><td>{p.value ?? '—'}</td><td>{p.note}</td></tr>
						{/each}
					</tbody>
				</table>
				{#if openRun.kind === 'manual' && openRun.points.length}
					<form method="POST" action="?/programFromRun" use:enhance class="flex flex-wrap items-end gap-3">
						<input type="hidden" name="runId" value={openRun._id} />
						<label><span class={label}>Program Name</span><input name="name" class="tron-input w-64" required /></label>
						<button class={btnPrimary} type="submit">Save As Program</button>
					</form>
				{/if}
			</div>
		{/if}
	{/if}
</div>

<script lang="ts">
	/**
	 * Maintenance → Movement Log (2026-11-06): every command BIMS sent that
	 * moved the arm, per servo, newest first, with how many times each servo
	 * moved and turned back in the window (shapes in $lib/robot-arm/move-log).
	 *
	 * Opentrons rows (2026-11-06): every command the arm line's OT-2 ran, with
	 * the robot's own start, end and seconds, on the same timeline as the arm;
	 * Link rows (2026-11-06): every BIMS → OT-2 hop, through the arm Pi's cable
	 * or the queue, with the Pi's and the robot's ms.
	 * Timing sets the three side by side ($lib/robot-arm/ot2-move-log).
	 *
	 * GPIO rows (2026-11-24): every change of the arm Pi's output pins
	 * (Bottom Solenoid, Top Solenoid, Conveyor Belt) with what turned it on, read from the Pi
	 * on each load, and a ⚠ row for a pin high with nothing to explain it
	 * ($lib/robot-arm/gpio-events).
	 *
	 * Filters (2026-11-06): device, a broad type group or one exact type
	 * ($lib/robot-arm/move-types), time, servo, and the newest N rows (100
	 * unless changed; All for every row), with "Showing N Of Total".
	 * Device, Type and Servo chips are sets (2026-12-10): click a chip to turn
	 * it on or off; the row's All turns every chip on. A device turned off
	 * hides its Type line. The chips and Exact Type filter the loaded rows in
	 * the browser, at once ($lib/robot-arm/move-pages); they live in page
	 * state only and start all on. Time and Newest (per device) still load
	 * from the server; Load More adds each device's next older rows (./more).
	 *
	 * Servo readings (2026-11-06): a Reading Before and Reading After row
	 * around each arm move; OT-2 home and rail lights outside a run.
	 *
	 * Frames (2026-11-06): a play's row opens to every frame the Pi was given
	 * (time, each servo's goal, fire steps), read on demand from ./frames.
	 *
	 * Arrival and Pose Saved (2026-11-10): an Arrival row follows every play
	 * (each servo's goal vs where it stopped, the load holding it, and the
	 * servo's own registers when the Pi has them); a Pose Saved row follows
	 * every pose save (what changed, and where the arm was). Show Servos
	 * opens the per-servo table ($lib/robot-arm/arrival).
	 *
	 * Trace (2026-11-11): an Arrival row keeps the arm sampled fast on the Pi
	 * right after the play; Show Servos adds each servo's swing, turns, speed
	 * of the shake and when it went steady, and Show Trace opens every sample,
	 * read on demand from ./trace.
	 *
	 * In Play (2026-11-11): an Arrival row keeps where each servo was during
	 * the play (read on the Pi after each frame); Show Servos adds each
	 * servo's largest error from its goals and its extra turns (wobble), and
	 * Show In Play opens every sample against its goal, from ./inplay.
	 */
	import { DEFAULT_JOINT_NAMES } from '$lib/robot-arm/recording-cleanup';
	import { goto, invalidateAll } from '$app/navigation';
	import { onMount, untrack } from 'svelte';
	import type { MoveLogSync } from '$lib/server/move-log-sync';
	import { kindTitle, summarizeServoMoves, type PlayFrames } from '$lib/robot-arm/move-log';
	import { summarizeTiming } from '$lib/robot-arm/ot2-move-log';
	import type { ServoTrace } from '$lib/robot-arm/arrival';
	import { MOVE_DEVICES, MOVE_GROUPS, MOVE_SERVOS, deviceOn, groupOfKind, groupOn, toggleChip, type MoveSelection } from '$lib/robot-arm/move-types';
	import { countMatching, devicesShowing, encodeCursors, kindCounts, mergeMoves, mergePages, moveMatches, shouldAutoLoad, visibleMoves, type DevicePage } from '$lib/robot-arm/move-pages';

	let { data } = $props();

	let logHidden = $state(false);

	// The OT-2, GPIO and video reads run once the log shows (2026-12-10), so a
	// slow bridge never holds up the page. New rows: the log is read again.
	let dev = $state.raw<Omit<MoveLogSync, 'wrote'>>({ ot2: [], gpio: null, video: null });
	let devReading = $state(true);
	let devError = $state<string | null>(null);
	onMount(() => {
		let gone = false;
		(async () => {
			try {
				const res = await fetch(`${BASE}/sync`, { method: 'POST' });
				if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
				const body = (await res.json()) as MoveLogSync;
				if (gone) return;
				dev = { ot2: body.ot2, gpio: body.gpio, video: body.video };
				if (body.wrote) await invalidateAll();
			} catch (err) {
				if (!gone) devError = err instanceof Error ? err.message : String(err);
			} finally {
				if (!gone) devReading = false;
			}
		})();
		return () => (gone = true);
	});

	/** Opened plays: their frames, or the read's error. */
	let openServos = $state<Record<string, boolean>>({});
	const servoReport = (m: (typeof data.moves)[number]) => m.arrival ?? m.poseSave?.arm ?? null;
	const signedN = (v: number | null | undefined) => (v == null ? '' : `${v > 0 ? '+' : ''}${v}`);
	const DIR_TITLES = { increasing: 'Increasing', decreasing: 'Decreasing', still: 'Still' } as const;
	let openInPlay = $state<Record<string, { rows: { t: number; frame: number; pos: (number | null)[]; goal: (number | null)[] }[] | null; error: string | null; loading: boolean }>>({});
	async function toggleInPlay(id: string) {
		if (openInPlay[id]) {
			delete openInPlay[id];
			return;
		}
		openInPlay[id] = { rows: null, error: null, loading: true };
		try {
			const res = await fetch(`${BASE}/inplay?id=${encodeURIComponent(id)}`);
			const body = await res.json();
			const samples: (number | null)[][] = body?.inPlay?.samples ?? [];
			const goals: (number | null)[][] = body?.goals ?? [];
			const rows = samples.map((r) => ({ t: r[0] ?? 0, frame: r[1] ?? 0, pos: r.slice(3, 9), goal: goals[r[1] ?? -1] ?? [] }));
			if (openInPlay[id]) openInPlay[id] = { rows, error: rows.length ? null : 'No In Play Samples Kept', loading: false };
		} catch (err) {
			if (openInPlay[id]) openInPlay[id] = { rows: null, error: err instanceof Error ? err.message : String(err), loading: false };
		}
	}
	let openTrace = $state<Record<string, { trace: ServoTrace | null; error: string | null; loading: boolean }>>({});
	async function toggleTrace(id: string) {
		if (openTrace[id]) {
			delete openTrace[id];
			return;
		}
		openTrace[id] = { trace: null, error: null, loading: true };
		try {
			const res = await fetch(`${BASE}/trace?id=${encodeURIComponent(id)}`);
			const body = await res.json();
			if (openTrace[id]) openTrace[id] = { trace: body.trace, error: body.trace ? null : 'No Trace Kept', loading: false };
		} catch (err) {
			if (openTrace[id]) openTrace[id] = { trace: null, error: err instanceof Error ? err.message : String(err), loading: false };
		}
	}
	let openFrames = $state<Record<string, { frames: PlayFrames | null; error: string | null; loading: boolean }>>({});

	async function toggleFrames(id: string) {
		if (openFrames[id]) {
			delete openFrames[id];
			return;
		}
		openFrames[id] = { frames: null, error: null, loading: true };
		try {
			const res = await fetch(`${BASE}/frames?id=${encodeURIComponent(id)}`);
			if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
			const body = (await res.json()) as { frames: PlayFrames | null };
			if (openFrames[id]) openFrames[id] = { frames: body.frames, error: body.frames ? null : 'No Frames Kept', loading: false };
		} catch (err) {
			if (openFrames[id]) openFrames[id] = { frames: null, error: err instanceof Error ? err.message : String(err), loading: false };
		}
	}

	const fireAt = (f: PlayFrames, t: number) => f.fires.filter((x) => x.t === t).map((x) => `${x.label} ${x.ms} ms`).join(', ');

	const BASE = '/manufacturing/cart-mfg/robot-arm/maintenance/moves';
	const windows = [
		{ minutes: 60, title: 'Last Hour' },
		{ minutes: 1440, title: 'Last 24 Hours' },
		{ minutes: 10080, title: 'Last 7 Days' },
		{ minutes: 0, title: 'All Time' }
	];
	const DEVICE_TITLES = { arm: 'Robot Arm', ot2: 'Opentron', link: 'Link', gpio: 'GPIO', video: 'Video' } as const;
	const GROUP_IDS = MOVE_GROUPS.map((g) => g.id);
	const servos = MOVE_SERVOS;

	const jointTitle = (sid: number) =>
		(DEFAULT_JOINT_NAMES[sid - 1] ?? '').split('_').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');

	// Chips and Exact Type: page state only, all on when the page opens; a Time or Newest change keeps them.
	let sel = $state<MoveSelection>({ devices: null, groups: null, servos: null });
	let kind = $state<string | null>(null);
	const armOn = $derived(deviceOn(sel, 'arm'));

	// Load More's older rows, until Time or Newest loads the page again.
	type Row = (typeof data.moves)[number];
	let added = $state.raw<Row[]>([]);
	let addedPages = $state.raw<DevicePage[] | null>(null);
	let moreLoading = $state(false);
	let moreError = $state<string | null>(null);
	$effect(() => {
		data.moves;
		added = [];
		addedPages = null;
		moreError = null;
	});
	const rows = $derived(added.length ? mergeMoves(data.moves, added) : data.moves);
	const pages = $derived(addedPages ?? data.pages);
	const showing = $derived(devicesShowing(data.buckets, sel, kind));
	const shown = $derived(visibleMoves(rows, sel, kind, pages, showing));
	const total = $derived(countMatching(data.buckets, sel, kind));
	const summary = $derived(summarizeServoMoves(shown));
	const timing = $derived(summarizeTiming(shown));
	const canLoadMore = $derived(pages.some((p) => p.more && showing.has(p.device)));

	async function loadMore() {
		const base = data.moves;
		moreLoading = true;
		moreError = null;
		try {
			const q = new URLSearchParams({ minutes: String(data.minutes), n: String(data.count), c: encodeCursors(pages) });
			const res = await fetch(`${BASE}/more?${q}`);
			if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
			const body = (await res.json()) as { moves: Row[]; pages: DevicePage[] };
			if (base !== data.moves) return;
			added = mergeMoves(added, body.moves);
			addedPages = mergePages(pages, body.pages);
		} catch (err) {
			if (base === data.moves) moreError = err instanceof Error ? err.message : String(err);
		} finally {
			moreLoading = false;
		}
	}

	// Auto Load More: chips that thin the list below the Newest number fetch older rows by themselves.
	let autoRuns = $state(0);
	let autoBefore = $state<number | null>(null);
	$effect(() => {
		sel;
		kind;
		data.moves;
		autoRuns = 0;
		autoBefore = null;
	});
	$effect(() => {
		const n = shown.length;
		if (!shouldAutoLoad({ shown: n, want: data.count, canLoadMore, loading: moreLoading, error: moreError !== null, runs: autoRuns, before: autoBefore })) return;
		untrack(() => {
			autoRuns += 1;
			autoBefore = n;
			void loadMore();
		});
	});

	/** Is the exact type still among the chips turned on? */
	const kindFits = (s: MoveSelection, k: string) => {
		const ks = data.buckets.filter((b) => b.kind === k);
		return !ks.length || ks.some((b) => moveMatches(s, null, b));
	};
	function choose(change: Partial<MoveSelection>) {
		sel = { ...sel, ...change };
		if (kind && !kindFits(sel, kind)) kind = null;
	}

	function href(change: { minutes?: number; count?: number | 'all' }): string {
		const v = { minutes: data.minutes, count: data.count, ...change };
		const q: string[] = [];
		if (v.minutes) q.push(`minutes=${v.minutes}`);
		if (v.count !== 100) q.push(`n=${v.count}`);
		return q.length ? `${BASE}?${q.join('&')}` : BASE;
	}

	// Only groups the window has rows for, of the devices turned on.
	const groupsLogged = $derived(new Set(data.buckets.map((b) => groupOfKind(b.device, b.kind)?.id)));
	const groupsShown = $derived(MOVE_GROUPS.filter((g) => deviceOn(sel, g.device) && groupsLogged.has(g.id)));
	const kindsShown = $derived(
		kindCounts(data.buckets, sel).sort((a, b) => a.device.localeCompare(b.device) || kindTitle(a.kind).localeCompare(kindTitle(b.kind)))
	);
	const kindDevices = $derived([...new Set(kindsShown.map((k) => k.device))]);

	function pickKind(e: Event) {
		kind = (e.currentTarget as HTMLSelectElement).value || null;
	}

	let countDraft = $state('');
	$effect(() => {
		countDraft = data.count === 'all' ? '' : String(data.count);
	});
	function applyCount() {
		const n = Math.floor(Number(countDraft));
		if (Number.isFinite(n) && n >= 1 && n !== data.count) goto(href({ count: n }));
	}

	function when(iso: string): string {
		const d = new Date(iso);
		return isNaN(d.getTime())
			? ''
			: d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
	}

	function ms(iso: string): string {
		const d = new Date(iso);
		return isNaN(d.getTime()) ? '' : `.${String(d.getMilliseconds()).padStart(3, '0')}`;
	}

	const secs = (n: number) => (n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2));
	const took = (m: { endAt?: string | null; durationMs: number | null }) => (m.endAt && m.durationMs != null ? `${secs(m.durationMs / 1000)} s` : '');
	const robotShort = (name: string | null | undefined) => (name ? name.replace(/^.*?([A-Z]\d{2})$/, '$1') : '');

	const armTiming = $derived(timing.filter((t) => t.device === 'arm'));
	const ot2Timing = $derived(timing.filter((t) => t.device === 'ot2'));
	const linkTiming = $derived(timing.filter((t) => t.device === 'link'));
	const sumS = (rows: { totalS: number }[]) => rows.reduce((s, t) => s + t.totalS, 0);

	const pill = 'rounded border px-2 py-0.5 text-xs transition-colors';
	const on = `${pill} border-[var(--color-tron-cyan)] text-[var(--color-tron-cyan)]`;
	const off = `${pill} border-[var(--color-tron-border)] text-[var(--color-tron-text-secondary)] hover:border-[var(--color-tron-cyan)]`;
	// A row's All is an action, not a category: a light blue fill.
	const allBtn = `${pill} border-[var(--color-tron-cyan)]/40 bg-[var(--color-tron-cyan)]/15 text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/25`;
	const label = 'w-20 shrink-0 font-semibold text-[var(--color-tron-text-secondary)]';
	// One Type line per device, in the order the groups list them.
	const typeDevices = $derived([...new Set(groupsShown.map((g) => g.device))]);
	const badge = 'rounded border px-1.5 py-px text-[10px] font-semibold uppercase tracking-wide';
</script>

<div class="mx-auto w-full min-w-0 max-w-6xl space-y-4 p-4">
	<div class="flex items-center justify-between">
		<h1 class="text-base font-semibold" style="color: var(--color-tron-cyan)">Movement Log</h1>
		<a
			href="/manufacturing/cart-mfg/robot-arm/maintenance"
			class="text-xs transition-colors hover:text-[var(--color-tron-cyan)]"
			style="color: var(--color-tron-text-secondary)"
		>
			← Maintenance
		</a>
	</div>

	{#snippet typeChip(g: (typeof MOVE_GROUPS)[number])}
		<button type="button" onclick={() => choose({ groups: toggleChip(sel.groups, GROUP_IDS, g.id) })} class={groupOn(sel, g.id) ? on : off}>{g.title}</button>
	{/snippet}
	<section class="min-w-0 space-y-2 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] p-3 text-xs">
		<div class="flex flex-wrap items-center gap-2">
			<span class={label}>Device</span>
			<button type="button" onclick={() => choose({ devices: null })} class={allBtn}>All</button>
			{#each MOVE_DEVICES as d (d)}
				<button type="button" onclick={() => choose({ devices: toggleChip(sel.devices, MOVE_DEVICES, d) })} class={deviceOn(sel, d) ? on : off}>{DEVICE_TITLES[d]}</button>
			{/each}
		</div>
		<div class="flex flex-wrap items-center gap-2">
			<span class={label}>Type</span>
			<button type="button" onclick={() => choose({ groups: null })} class={allBtn}>All Types</button>
			{#if typeDevices.length === 1}
				{#each groupsShown as g (g.id)}{@render typeChip(g)}{/each}
			{/if}
		</div>
		{#if typeDevices.length > 1}
			{#each typeDevices as dev (dev)}
				<div class="flex flex-wrap items-center gap-2">
					<span class="w-20 shrink-0 pl-2 text-[var(--color-tron-text-secondary)]">{DEVICE_TITLES[dev]}</span>
					{#each groupsShown.filter((g) => g.device === dev) as g (g.id)}{@render typeChip(g)}{/each}
				</div>
			{/each}
		{/if}
		<div class="flex flex-wrap items-center gap-2">
			<span class={label}>Exact Type</span>
			<select
				value={kind ?? ''}
				onchange={pickKind}
				class="min-w-0 max-w-full rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] px-2 py-0.5 text-xs"
				style="color: var(--color-tron-text)"
			>
				<option value="">All</option>
				{#each kindDevices as dev (dev)}
					<optgroup label={DEVICE_TITLES[dev]}>
						{#each kindsShown.filter((k) => k.device === dev) as k (k.kind)}
							<option value={k.kind}>{kindTitle(k.kind)} ({k.count})</option>
						{/each}
					</optgroup>
				{/each}
			</select>
		</div>
		<div class="flex flex-wrap items-center gap-2">
			<span class={label}>Time</span>
			{#each windows as w (w.minutes)}
				<a href={href({ minutes: w.minutes })} class={data.minutes === w.minutes ? on : off}>{w.title}</a>
			{/each}
		</div>
		{#if armOn}
			<div class="flex flex-wrap items-center gap-2">
				<span class={label}>Servo</span>
				<button type="button" onclick={() => choose({ servos: null })} class={allBtn}>All Servos</button>
				{#each MOVE_SERVOS as s (s)}
					<button type="button" onclick={() => choose({ servos: toggleChip(sel.servos, MOVE_SERVOS, s) })} class={!sel.servos || sel.servos.includes(s) ? on : off}>Servo {s}</button>
				{/each}
			</div>
		{/if}
		<div class="flex flex-wrap items-center gap-2">
			<span class={label}>Newest</span>
			<input
				type="number"
				min="1"
				step="1"
				bind:value={countDraft}
				onchange={applyCount}
				onkeydown={(e) => e.key === 'Enter' && applyCount()}
				class="w-20 rounded border px-2 py-0.5 font-mono text-xs {data.count === 'all' ? 'border-[var(--color-tron-border)]' : 'border-[var(--color-tron-cyan)]'} bg-[var(--color-tron-bg-secondary)]"
				style="color: var(--color-tron-text)"
				aria-label="Newest Number Of Moves"
			/>
			<a href={href({ count: 'all' })} class={data.count === 'all' ? on : off}>All</a>
			{#if !data.movesError}
				<span class="ml-2" style="color: var(--color-tron-text-secondary)">
					Showing <span class="font-mono" style="color: var(--color-tron-text)">{shown.length}</span> Of
					<span class="font-mono" style="color: var(--color-tron-text)">{total}</span>
				</span>
			{/if}
		</div>
	</section>

	{#if devReading}
		<p class="text-xs" style="color: var(--color-tron-text-secondary)">Reading Devices…</p>
	{:else if devError}
		<p class="text-xs" style="color: var(--color-tron-text-secondary)">Devices Not Read: {devError}</p>
	{/if}
	{#each dev.ot2 as r, i (i)}
		{#if r.error}
			<div class="rounded border border-red-500/40 bg-red-900/10 p-2 text-xs text-red-300">Opentron {robotShort(r.robot)} Not Read: {r.error}</div>
		{:else if r.pending && r.logged > 0}
			<p class="text-xs" style="color: var(--color-tron-text-secondary)">More Opentron {robotShort(r.robot)} Commands Load On Refresh</p>
		{/if}
	{/each}
	{#if dev.video?.error && sel.devices?.length === 1 && sel.devices[0] === 'video'}
		<p class="text-xs" style="color: var(--color-tron-text-secondary)">Video Log Not Read: {dev.video.error}</p>
	{/if}
	{#if dev.gpio?.error}
		<p class="text-xs" style="color: var(--color-tron-text-secondary)">GPIO Not Read: {dev.gpio.error}</p>
	{/if}
	{#each dev.gpio?.warnings ?? [] as w (w)}
		<div class="rounded border border-yellow-500/40 bg-yellow-900/10 p-2 text-xs text-yellow-300">{w}</div>
	{/each}

	{#if data.movesError}
		<div class="rounded border border-red-500/40 bg-red-900/10 p-3 text-sm text-red-300">{data.movesError}</div>
	{:else}
		{#if timing.length}
			<section class="min-w-0 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] p-3">
				<h2 class="mb-2 text-sm font-semibold" style="color: var(--color-tron-cyan)">Timing</h2>
				<div class="grid grid-cols-1 gap-4 md:grid-cols-3">
					{#each [{ title: 'Robot Arm', rows: armTiming }, { title: 'Opentron', rows: ot2Timing }, { title: 'Link', rows: linkTiming }] as g (g.title)}
						<div class="min-w-0">
							<div class="mb-1 flex items-baseline justify-between text-xs">
								<span class="font-semibold" style="color: var(--color-tron-text)">{g.title}</span>
								<span class="font-mono" style="color: var(--color-tron-text-secondary)">{secs(sumS(g.rows))} s</span>
							</div>
							{#if !g.rows.length}
								<p class="text-xs" style="color: var(--color-tron-text-secondary)">Nothing Timed</p>
							{:else}
								<div class="overflow-x-auto"><table class="w-full text-left text-xs">
									<thead style="color: var(--color-tron-text-secondary)">
										<tr><th class="py-1 pr-3">Type</th><th class="pr-3">Count</th><th class="pr-3">Total</th><th class="pr-3">Average</th><th class="pr-3">Longest</th></tr>
									</thead>
									<tbody>
										{#each g.rows as t (t.kind)}
											<tr class="border-t border-[var(--color-tron-border)]" style="color: var(--color-tron-text)">
												<td class="py-1 pr-3">{kindTitle(t.kind)}</td>
												<td class="pr-3 font-mono">{t.count}</td>
												<td class="pr-3 font-mono">{secs(t.totalS)} s</td>
												<td class="pr-3 font-mono">{secs(t.avgS)} s</td>
												<td class="pr-3 font-mono">{secs(t.maxS)} s</td>
											</tr>
										{/each}
									</tbody>
								</table></div>
							{/if}
						</div>
					{/each}
				</div>
			</section>
		{/if}

		{#if armOn}
			<section class="min-w-0 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] p-3">
				<div class="overflow-x-auto"><table class="w-full text-left text-xs">
					<thead style="color: var(--color-tron-text-secondary)">
						<tr><th class="py-1 pr-3">Servo</th><th class="pr-3">Joint</th><th class="pr-3">Moves</th><th class="pr-3">Direction Changes</th></tr>
					</thead>
					<tbody>
						{#each summary as s (s.servo)}
							<tr class="border-t border-[var(--color-tron-border)]" style="color: var(--color-tron-text)">
								<td class="py-1 pr-3">{s.servo}</td>
								<td class="pr-3">{jointTitle(s.servo)}</td>
								<td class="pr-3 font-mono">{s.moves}</td>
								<td class="pr-3 font-mono">{s.reversals}</td>
							</tr>
						{/each}
					</tbody>
				</table></div>
			</section>
		{/if}

		<section class="min-w-0 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] p-3">
			<div class="flex flex-wrap items-center justify-between gap-2">
				<h3 class="text-sm font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">Movement Log</h3>
				<button
					type="button"
					onclick={() => (logHidden = !logHidden)}
					class="rounded border px-2 py-0.5 text-xs"
					style="border-color: var(--color-tron-cyan); color: var(--color-tron-cyan)"
					aria-expanded={!logHidden}
				>
					{logHidden ? 'Show' : 'Hide'}
				</button>
			</div>
			{#if !logHidden}
				{#if !shown.length}
					<p class="mt-2 text-xs" style="color: var(--color-tron-text-secondary)">No Movements Logged</p>
				{:else}
					<div class="mt-2 overflow-x-auto"><table class="w-full text-left text-xs">
						<thead style="color: var(--color-tron-text-secondary)">
							<tr>
								<th class="py-1 pr-3">When</th><th class="pr-3">Device</th><th class="pr-3">Type</th><th class="pr-3">Movement</th><th class="pr-3">Took</th><th class="pr-3">Result</th><th class="pr-3">From</th><th class="pr-3">By</th>
							</tr>
						</thead>
						<tbody>
							{#each shown as m (m._id)}
								<tr class="border-t border-[var(--color-tron-border)]" style="color: var(--color-tron-text)">
									<td class="whitespace-nowrap py-1 pr-3" style="color: var(--color-tron-text-secondary)">{when(m.at)}<span class="opacity-60">{ms(m.at)}</span></td>
									<td class="whitespace-nowrap pr-3">
										{#if m.device === 'ot2'}
											<span class="{badge} border-[var(--color-tron-cyan)] text-[var(--color-tron-cyan)]">Opentron</span>
											<span class="ml-1" style="color: var(--color-tron-text-secondary)">{robotShort(m.robot?.name)}</span>
										{:else if m.device === 'link'}
											<span class="{badge} border-[var(--color-tron-border)]" style="color: var(--color-tron-text-secondary)">Link</span>
										{:else if m.device === 'gpio'}
											<span class="{badge} border-[var(--color-tron-border)]" style="color: var(--color-tron-text)">GPIO</span>
										{:else if m.device === 'video'}
											<span class="{badge} border-[var(--color-tron-border)]" style="color: var(--color-tron-text)">Video</span>
										{:else}
											<span class="{badge} border-[var(--color-tron-orange)] text-[var(--color-tron-orange)]">Robot Arm</span>
										{/if}
									</td>
									<td class="whitespace-nowrap pr-3">
										{kindTitle(m.kind)}
										{#if groupOfKind(m.device, m.kind)}<span class="ml-1" style="color: var(--color-tron-text-secondary)">{groupOfKind(m.device, m.kind)?.title}</span>{/if}
									</td>
									<td class="pr-3 font-mono">
										{m.line}
										{#if m.frameCount}
											<button
												type="button"
												onclick={() => toggleFrames(m._id)}
												class="ml-2 rounded border px-1.5 py-px font-sans text-[10px]"
												style="border-color: var(--color-tron-cyan); color: var(--color-tron-cyan)"
												aria-expanded={!!openFrames[m._id]}
											>
												{openFrames[m._id] ? 'Hide Frames' : 'Show Frames'}
											</button>
										{/if}
										{#if servoReport(m)}
											<button
												type="button"
												onclick={() => (openServos[m._id] = !openServos[m._id])}
												class="ml-2 rounded border px-1.5 py-px font-sans text-[10px]"
												style="border-color: var(--color-tron-cyan); color: var(--color-tron-cyan)"
												aria-expanded={!!openServos[m._id]}
											>
												{openServos[m._id] ? 'Hide Servos' : 'Show Servos'}
											</button>
										{/if}
										{#if m.arrival?.tracking?.length}
											<button
												type="button"
												onclick={() => toggleInPlay(m._id)}
												class="ml-2 rounded border px-1.5 py-px font-sans text-[10px]"
												style="border-color: var(--color-tron-cyan); color: var(--color-tron-cyan)"
												aria-expanded={!!openInPlay[m._id]}
											>
												{openInPlay[m._id] ? 'Hide In Play' : 'Show In Play'}
											</button>
										{/if}
										{#if m.arrival?.motion?.length}
											<button
												type="button"
												onclick={() => toggleTrace(m._id)}
												class="ml-2 rounded border px-1.5 py-px font-sans text-[10px]"
												style="border-color: var(--color-tron-cyan); color: var(--color-tron-cyan)"
												aria-expanded={!!openTrace[m._id]}
											>
												{openTrace[m._id] ? 'Hide Trace' : 'Show Trace'}
											</button>
										{/if}
									</td>
									<td class="whitespace-nowrap pr-3 font-mono">{took(m)}</td>
									<td class="pr-3">
										{#if m.device === 'gpio' || m.device === 'video'}
											{#if m.ok}<span class="text-green-300">Logged</span>
											{:else}<span class="text-yellow-300">⚠</span><span class="ml-1" style="color: var(--color-tron-text-secondary)">{m.error}</span>{/if}
										{:else if m.ok}
											{#if m.kind === 'arrival'}
												{#if m.arrival?.reached === true}<span class="text-green-300">Reached</span>
												{:else if m.arrival?.reached === false}<span class="text-yellow-300">Missed</span>
												{:else}<span style="color: var(--color-tron-text-secondary)">Not Read</span>{/if}
											{:else}
												<span class="text-green-300">{m.device === 'ot2' ? 'Done' : m.device === 'link' ? 'Answered' : m.kind === 'pose_save' ? 'Saved' : m.kind.startsWith('reading_') ? 'Read' : 'Sent'}</span>
											{/if}
										{:else if m.cancelled}
											<span style="color: var(--color-tron-text-secondary)">Cancelled</span>
										{:else}
											<span class="text-red-300">Failed</span>
											<span class="ml-1" style="color: var(--color-tron-text-secondary)">{m.error}</span>
										{/if}
									</td>
									<td class="whitespace-nowrap pr-3" style="color: var(--color-tron-text-secondary)">{m.from ?? ''}</td>
									<td class="whitespace-nowrap pr-3">{m.movedBy?.username ?? ''}</td>
								</tr>
								{#if openServos[m._id] && servoReport(m)}
									{@const rep = servoReport(m)!}
									{@const regs = m.servoState ?? null}
									{@const motion = m.arrival?.motion ?? null}
									{@const tracking = m.arrival?.tracking ?? null}
									<tr>
										<td colspan="8" class="pb-2 pl-6">
											<div class="overflow-auto rounded border border-[var(--color-tron-border)]">
												<table class="w-full text-left font-mono text-[11px]">
													<thead style="color: var(--color-tron-text-secondary)">
														<tr>
															<th class="px-2 py-1">Servo</th><th class="pr-3">Goal</th><th class="pr-3">From</th><th class="pr-3">Asked</th><th class="pr-3">Moved</th><th class="pr-3">At</th><th class="pr-3">Off</th><th class="pr-3">Direction</th><th class="pr-3">Load</th><th class="pr-3">Speed</th><th class="pr-3">°C</th><th class="pr-3">Torque</th><th class="pr-3">Within {rep.toleranceSteps}</th>
															{#if tracking}<th class="pr-3">In Play Max Error</th><th class="pr-3">At (s)</th><th class="pr-3">RMS Error</th><th class="pr-3">Goal Turns</th><th class="pr-3">Actual Turns</th><th class="pr-3">Extra Turns</th>{/if}
															{#if motion}<th class="pr-3">Swing</th><th class="pr-3">Turns</th><th class="pr-3">Shake (Hz)</th><th class="pr-3">Steady After (s)</th><th class="pr-3">Load Range</th>{/if}
															{#if regs}<th class="pr-3">Goal Register</th><th class="pr-3">Current (mA)</th><th class="pr-3">Moving</th><th class="pr-3">Errors</th><th class="pr-3">P</th><th class="pr-3">D</th><th class="pr-3">I</th><th class="pr-3">Torque Limit</th>{/if}
														</tr>
													</thead>
													<tbody>
														{#each rep.servos as s (s.servo)}
															{@const g = regs?.find((x) => x.id === s.servo)}
															{@const mo = motion?.find((x) => x.servo === s.servo)}
															{@const tk = tracking?.find((x) => x.servo === s.servo)}
															<tr class="border-t border-[var(--color-tron-border)]" style="color: var(--color-tron-text)">
																<td class="px-2">{s.servo} {jointTitle(s.servo)}</td>
																<td class="pr-3">{s.target}</td>
																<td class="pr-3">{s.from ?? ''}</td>
																<td class="pr-3">{signedN(s.asked)}</td>
																<td class="pr-3">{signedN(s.moved)}</td>
																<td class="pr-3">{s.position ?? ''}</td>
																<td class="pr-3" class:text-yellow-300={s.reached === false}>{signedN(s.off)}</td>
																<td class="pr-3">{s.direction ? DIR_TITLES[s.direction] : ''}</td>
																<td class="pr-3">{s.load ?? ''}</td>
																<td class="pr-3">{s.speed ?? ''}</td>
																<td class="pr-3">{s.temperature ?? ''}</td>
																<td class="pr-3">{s.torque == null ? '' : s.torque ? 'On' : 'Off'}</td>
																<td class="pr-3">{s.reached == null ? '' : s.reached ? 'Yes' : 'No'}</td>
																{#if tracking}
																	<td class="pr-3">{signedN(tk?.maxErr)}</td>
																	<td class="pr-3">{tk?.maxErrAtS ?? ''}</td>
																	<td class="pr-3">{tk?.rmsErr ?? ''}</td>
																	<td class="pr-3">{tk?.goalTurns ?? ''}</td>
																	<td class="pr-3">{tk?.actualTurns ?? ''}</td>
																	<td class="pr-3" class:text-yellow-300={!!tk?.wobble}>{tk ? signedN(tk.extraTurns) : ''}</td>
																{/if}
																{#if motion}
																	<td class="pr-3" class:text-yellow-300={!!mo?.shaking}>{mo?.swing ?? ''}</td>
																	<td class="pr-3" class:text-yellow-300={!!mo?.shaking}>{mo?.turns ?? ''}</td>
																	<td class="pr-3">{mo?.hz ?? ''}</td>
																	<td class="pr-3">{mo ? (mo.steadyAfterS ?? 'Not Steady') : ''}</td>
																	<td class="pr-3">{mo?.loadMin != null ? `${mo.loadMin} To ${mo.loadMax}` : ''}</td>
																{/if}
																{#if regs}
																	<td class="pr-3">{g?.goalPosition ?? ''}</td>
																	<td class="pr-3">{g?.currentMa ?? ''}</td>
																	<td class="pr-3">{g?.moving == null ? '' : g.moving ? 'Yes' : 'No'}</td>
																	<td class="pr-3" class:text-yellow-300={!!g?.errors.length}>{g?.errors.join(', ') ?? ''}</td>
																	<td class="pr-3">{g?.p ?? ''}</td>
																	<td class="pr-3">{g?.d ?? ''}</td>
																	<td class="pr-3">{g?.i ?? ''}</td>
																	<td class="pr-3">{g?.torqueLimit ?? ''}</td>
																{/if}
															</tr>
														{/each}
													</tbody>
												</table>
											</div>
										</td>
									</tr>
								{/if}
								{#if openInPlay[m._id]}
									{@const o = openInPlay[m._id]}
									<tr>
										<td colspan="8" class="pb-2 pl-6">
											{#if o.loading}
												<p class="text-xs" style="color: var(--color-tron-text-secondary)">Loading In Play</p>
											{:else if o.error || !o.rows}
												<p class="text-xs text-red-300">{o.error ?? 'No In Play Samples Kept'}</p>
											{:else}
												<div class="max-h-96 overflow-auto rounded border border-[var(--color-tron-border)]">
													<table class="w-full text-left font-mono text-[11px]">
														<thead class="sticky top-0 bg-[var(--color-tron-surface)]" style="color: var(--color-tron-text-secondary)">
															<tr>
																<th class="px-2 py-1">Time</th><th class="pr-3">Frame</th>
																{#each servos as s (s)}<th class="pr-3">Servo {s}</th><th class="pr-3">Error {s}</th>{/each}
															</tr>
														</thead>
														<tbody>
															{#each o.rows as r, i (i)}
																<tr class="border-t border-[var(--color-tron-border)]" style="color: var(--color-tron-text)">
																	<td class="px-2">{r.t.toFixed(3)} s</td>
																	<td class="pr-3">{r.frame + 1}</td>
																	{#each servos as s (s)}
																		{@const p = r.pos[s - 1]}
																		{@const g = r.goal[s - 1]}
																		<td class="pr-3">{p ?? ''}</td>
																		<td class="pr-3" style="color: var(--color-tron-text-secondary)">{p != null && g != null ? signedN(p - g) : ''}</td>
																	{/each}
																</tr>
															{/each}
														</tbody>
													</table>
												</div>
											{/if}
										</td>
									</tr>
								{/if}
								{#if openTrace[m._id]}
									{@const o = openTrace[m._id]}
									<tr>
										<td colspan="8" class="pb-2 pl-6">
											{#if o.loading}
												<p class="text-xs" style="color: var(--color-tron-text-secondary)">Loading Trace</p>
											{:else if o.error || !o.trace}
												<p class="text-xs text-red-300">{o.error ?? 'No Trace Kept'}</p>
											{:else}
												{@const tr = o.trace}
												<p class="mb-1 text-xs" style="color: var(--color-tron-text-secondary)">{tr.t.length} Samples{tr.achievedHz != null ? `  ${tr.achievedHz} Hz` : ''}{tr.stopped ? `  Stopped: ${tr.stopped}` : ''}</p>
												<div class="max-h-96 overflow-auto rounded border border-[var(--color-tron-border)]">
													<table class="w-full text-left font-mono text-[11px]">
														<thead class="sticky top-0 bg-[var(--color-tron-surface)]" style="color: var(--color-tron-text-secondary)">
															<tr>
																<th class="px-2 py-1">Time</th>
																{#each tr.servos as sv (sv.id)}<th class="pr-3">Servo {sv.id}</th><th class="pr-3">Load {sv.id}</th>{/each}
															</tr>
														</thead>
														<tbody>
															{#each tr.t as tt, i (i)}
																<tr class="border-t border-[var(--color-tron-border)]" style="color: var(--color-tron-text)">
																	<td class="px-2">{tt.toFixed(3)} s</td>
																	{#each tr.servos as sv (sv.id)}<td class="pr-3">{sv.position[i] ?? ''}</td><td class="pr-3" style="color: var(--color-tron-text-secondary)">{sv.load[i] ?? ''}</td>{/each}
																</tr>
															{/each}
														</tbody>
													</table>
												</div>
											{/if}
										</td>
									</tr>
								{/if}
								{#if openFrames[m._id]}
									{@const o = openFrames[m._id]}
									<tr>
										<td colspan="8" class="pb-2 pl-6">
											{#if o.loading}
												<p class="text-xs" style="color: var(--color-tron-text-secondary)">Loading Frames</p>
											{:else if o.error || !o.frames}
												<p class="text-xs text-red-300">{o.error ?? 'No Frames Kept'}</p>
											{:else}
												{@const f = o.frames}
												<div class="max-h-96 overflow-auto rounded border border-[var(--color-tron-border)]">
													<table class="w-full text-left font-mono text-[11px]">
														<thead class="sticky top-0 bg-[var(--color-tron-surface)]" style="color: var(--color-tron-text-secondary)">
															<tr>
																<th class="px-2 py-1">Frame</th><th class="pr-3">Time</th>
																{#each servos as s (s)}<th class="pr-3">Servo {s}</th>{/each}
																<th class="pr-3">Fire</th>
															</tr>
														</thead>
														<tbody>
															{#each f.t as t, i (i)}
																<tr class="border-t border-[var(--color-tron-border)]" style="color: var(--color-tron-text)">
																	<td class="px-2">{i + 1}</td>
																	<td class="pr-3">{t.toFixed(3)} s</td>
																	{#each servos as s (s)}<td class="pr-3">{f.goals[i]?.[s - 1] ?? ''}</td>{/each}
																	<td class="pr-3">{fireAt(f, t)}</td>
																</tr>
															{/each}
														</tbody>
													</table>
												</div>
											{/if}
										</td>
									</tr>
								{/if}
							{/each}
						</tbody>
					</table></div>
				{/if}
				{#if canLoadMore}
					<div class="mt-2 flex flex-wrap items-center gap-2">
						<button
							type="button"
							onclick={loadMore}
							disabled={moreLoading}
							class="rounded border px-2 py-0.5 text-xs disabled:opacity-50"
							style="border-color: var(--color-tron-cyan); color: var(--color-tron-cyan)"
						>
							{moreLoading ? 'Loading…' : 'Load More'}
						</button>
						{#if moreError}<span class="text-xs text-red-300">{moreError}</span>{/if}
					</div>
				{/if}
			{/if}
		</section>
	{/if}
</div>

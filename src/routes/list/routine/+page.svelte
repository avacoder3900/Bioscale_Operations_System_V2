<script lang="ts">
	import { invalidateAll } from '$app/navigation';
	import { navigating } from '$app/state';
	import { LIST_STATUS_META, type ListStatus } from '$lib/shared/list-status';

	let { data } = $props();

	const KINDS = [
		{ key: 'cleaning', label: 'Cleaning', noun: 'cleaning' },
		{ key: 'pm', label: 'Maintenance', noun: 'maintenance' },
		{ key: 'supply', label: 'Supply', noun: 'supply work' }
	] as const;
	const kind = $derived(data.kind);
	const kindMeta = $derived(KINDS.find((k) => k.key === kind) ?? KINDS[0]);
	const roster = $derived(data.roster);
	const fairnessById = $derived(new Map(data.fairness.map((f) => [f.userId, f])));
	const itemCount = $derived(data.groups.reduce((n, g) => n + g.items.length, 0));

	let busy = $state(false);
	let refreshing = $state(false);
	// Skeleton rows while a tab is loading or the page is re-reading after a change.
	const loading = $derived(navigating.to?.url.pathname === '/list/routine' || refreshing);
	let error = $state<string | null>(null);
	let notice = $state<string | null>(null);
	let lastResult = $state<{ kind: string; created: number; skipped: number; redated: number; toHolding: number; errors: string[] } | null>(null);

	let addUserId = $state('');
	let awayUserId = $state('');
	let awayFrom = $state('');
	let awayTo = $state('');
	let awayNote = $state('');

	async function call(method: string, url: string, body?: unknown): Promise<any> {
		const res = await fetch(url, {
			method,
			headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
			body: body === undefined ? undefined : JSON.stringify(body)
		});
		const out = await res.json().catch(() => ({}));
		if (!res.ok) throw new Error(out?.error ?? out?.message ?? `Request failed (${res.status})`);
		return out;
	}

	async function refresh() {
		refreshing = true;
		try {
			await invalidateAll();
		} finally {
			refreshing = false;
		}
	}

	async function act(fn: () => Promise<string | null>) {
		busy = true;
		error = null;
		notice = null;
		try {
			notice = await fn();
			await refresh();
		} catch (e: any) {
			error = e?.message ?? 'Something went wrong. Try again.';
		} finally {
			busy = false;
		}
	}

	const nextLine = (r: { nextUp: string[] } | null | undefined) => (r?.nextUp?.length ? `Next up: ${r.nextUp[0]}.` : 'Nobody is available for the next turn.');

	const generate = () =>
		act(async () => {
			const r = await call('POST', '/api/routine/generate', { kind });
			lastResult = { ...r, kind };
			return null;
		});

	const saveMembers = (memberIds: string[]) =>
		act(async () => {
			const r = await call('PUT', '/api/routine/roster', { kind, memberIds });
			return `Roster saved. ${nextLine(r.roster)}`;
		});

	const memberIds = () => (roster?.members ?? []).map((m) => m._id);
	const createRoster = () => saveMembers([]);
	const addMember = () => {
		if (!addUserId) return;
		const id = addUserId;
		addUserId = '';
		return saveMembers([...memberIds(), id]);
	};
	const removeMember = (id: string) => saveMembers(memberIds().filter((x) => x !== id));
	const move = (index: number, by: number) => {
		const ids = memberIds();
		const to = index + by;
		if (to < 0 || to >= ids.length) return;
		[ids[index], ids[to]] = [ids[to], ids[index]];
		return saveMembers(ids);
	};

	// Drag to reorder (mouse); the arrow buttons do the same by touch and keyboard.
	let dragIndex = $state<number | null>(null);
	let dropIndex = $state<number | null>(null);
	function dragStart(e: DragEvent, i: number) {
		dragIndex = i;
		e.dataTransfer?.setData('text/plain', String(i));
		if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
	}
	function dragOver(e: DragEvent, i: number) {
		if (dragIndex === null) return;
		e.preventDefault();
		dropIndex = i;
	}
	function dragEnd() {
		dragIndex = dropIndex = null;
	}
	function drop(e: DragEvent, i: number) {
		e.preventDefault();
		const from = dragIndex;
		dragEnd();
		if (from === null || from === i) return;
		const ids = memberIds();
		const [moved] = ids.splice(from, 1);
		ids.splice(i, 0, moved);
		return saveMembers(ids);
	}

	const addAway = () =>
		act(async () => {
			const r = await call('POST', '/api/routine/roster/away', { kind, userId: awayUserId, from: awayFrom, to: awayTo || awayFrom, note: awayNote });
			awayUserId = awayFrom = awayTo = awayNote = '';
			return `Away period saved. ${nextLine(r.roster)}`;
		});
	const markAwayToday = (userId: string) =>
		act(async () => {
			const r = await call('POST', '/api/routine/roster/away', { kind, userId, from: data.today, to: data.today, note: 'Away today' });
			return `Marked away today. ${nextLine(r.roster)}`;
		});
	const removeAway = (awayId: string) =>
		act(async () => {
			const r = await call('DELETE', `/api/routine/roster/away/${encodeURIComponent(awayId)}?kind=${kind}`);
			return `Away period removed. ${nextLine(r.roster)}`;
		});

	// ---- Maintenance: checklists and sign-off
	type Result = { itemId: string; done: boolean; value: string };
	let checklists = $state<Record<string, Result[]>>({});
	let signOffNotes = $state<Record<string, string>>({});
	function resultsFor(item: { id: string; checklist: { _id: string }[]; results: { itemId: string; done: boolean; value?: string | null }[] }): Result[] {
		if (!checklists[item.id]) {
			checklists[item.id] = item.checklist.map((c) => {
				const r = item.results.find((x) => x.itemId === c._id);
				return { itemId: c._id, done: !!r?.done, value: r?.value ?? '' };
			});
		}
		return checklists[item.id];
	}
	const saveChecklist = (taskId: string) =>
		act(async () => {
			await call('PUT', `/api/routine/pm/items/${encodeURIComponent(taskId)}/checklist`, { results: checklists[taskId] ?? [] });
			return 'Checklist saved.';
		});
	const signOff = (taskId: string) =>
		act(async () => {
			await call('POST', `/api/routine/pm/items/${encodeURIComponent(taskId)}/complete`, { results: checklists[taskId], notes: signOffNotes[taskId] ?? '' });
			delete checklists[taskId];
			return 'Maintenance signed off.';
		});

	// ---- Maintenance: schedule editor
	type PmForm = {
		id: string | null; title: string; instructions: string;
		targetType: string; targetId: string; targetName: string;
		triggerKind: string; freqKind: string; interval: number; daysOfWeek: number[]; dayOfMonth: number; startDate: string;
		counter: string; every: number; currentCount: number; leadDays: number; intervalDays: number;
		assignedToId: string; checklist: { _id?: string; text: string; requiresValue: boolean; unit: string }[];
	};
	let pmForm = $state<PmForm | null>(null);
	const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
	function newPm() {
		pmForm = {
			id: null, title: '', instructions: '', targetType: 'equipment', targetId: '', targetName: '',
			triggerKind: 'calendar', freqKind: 'daily', interval: 30, daysOfWeek: [], dayOfMonth: 1, startDate: data.today,
			counter: 'equipment.usageLog', every: 50, currentCount: 0, leadDays: 14, intervalDays: 365, assignedToId: '', checklist: []
		};
	}
	function editPm(s: NonNullable<typeof data.pm>['schedules'][number]) {
		const t = s.trigger;
		pmForm = {
			id: s.id, title: s.title, instructions: s.instructions ?? '',
			targetType: s.target.type, targetId: s.target.id ?? '', targetName: s.target.name ?? '',
			triggerKind: t.kind, freqKind: t.frequency?.kind ?? 'daily', interval: t.frequency?.interval ?? 1,
			daysOfWeek: [...(t.frequency?.daysOfWeek ?? [])], dayOfMonth: t.frequency?.dayOfMonth ?? 1, startDate: t.startDate ?? data.today,
			counter: t.counter ?? 'equipment.usageLog', every: t.every ?? 50, currentCount: t.currentCount ?? 0,
			leadDays: t.leadDays ?? 14, intervalDays: t.intervalDays ?? 365,
			assignedToId: s.assignedTo?._id ?? '', checklist: s.checklist.map((c) => ({ _id: c._id, text: c.text, requiresValue: c.requiresValue, unit: c.unit ?? '' }))
		};
	}
	function toggleDay(d: number) {
		if (!pmForm) return;
		pmForm.daysOfWeek = pmForm.daysOfWeek.includes(d) ? pmForm.daysOfWeek.filter((x) => x !== d) : [...pmForm.daysOfWeek, d].sort();
	}
	const savePm = () =>
		act(async () => {
			const f = pmForm!;
			const trigger =
				f.triggerKind === 'calendar'
					? { kind: 'calendar', frequency: { kind: f.freqKind, interval: f.interval, daysOfWeek: f.daysOfWeek, dayOfMonth: f.dayOfMonth }, startDate: f.startDate }
					: f.triggerKind === 'usage'
						? { kind: 'usage', counter: f.counter, every: f.every, ...(f.counter === 'manual' ? { currentCount: f.currentCount } : {}) }
						: { kind: 'calibration_due', leadDays: f.leadDays, intervalDays: f.intervalDays };
			const body = {
				title: f.title, instructions: f.instructions,
				target: { type: f.targetType, id: f.targetId, name: f.targetName },
				trigger, assignedToId: f.assignedToId || null, checklist: f.checklist
			};
			if (f.id) await call('PUT', `/api/routine/pm/schedules/${encodeURIComponent(f.id)}`, body);
			else await call('POST', '/api/routine/pm/schedules', body);
			pmForm = null;
			return 'Schedule saved.';
		});
	const retirePm = (id: string) =>
		act(async () => {
			await call('DELETE', `/api/routine/pm/schedules/${encodeURIComponent(id)}`);
			return 'Schedule retired.';
		});
	let counts = $state<Record<string, string>>({});
	const saveCount = (id: string) =>
		act(async () => {
			await call('POST', `/api/routine/pm/schedules/${encodeURIComponent(id)}/count`, { count: counts[id] });
			delete counts[id];
			return 'Counter saved.';
		});

	// ---- Supply: target editor
	type SupplyForm = { id: string | null; name: string; metricKind: string; value: number; partId: string; params: Record<string, any>; target: number; reorderPoint: number; batchSize: number; notes: string };
	let supplyForm = $state<SupplyForm | null>(null);
	function newSupply() {
		supplyForm = { id: null, name: '', metricKind: 'manual', value: 0, partId: '', params: {}, target: 10, reorderPoint: 3, batchSize: 10, notes: '' };
	}
	function editSupply(t: NonNullable<typeof data.supply>['targets'][number]) {
		supplyForm = {
			id: t.id, name: t.name, metricKind: t.metricKind, value: Number(t.params?.value ?? 0), partId: String(t.params?.partId ?? ''), params: t.params ?? {},
			target: t.target, reorderPoint: t.reorderPoint, batchSize: t.batchSize, notes: t.notes ?? ''
		};
	}
	const saveSupply = () =>
		act(async () => {
			const f = supplyForm!;
			const params = f.metricKind === 'manual' ? { value: f.value } : f.metricKind === 'part_stock' ? { partId: f.partId } : f.params;
			const body = { name: f.name, metric: { kind: f.metricKind, params }, target: f.target, reorderPoint: f.reorderPoint, batchSize: f.batchSize, notes: f.notes };
			if (f.id) await call('PUT', `/api/routine/supply/targets/${encodeURIComponent(f.id)}`, body);
			else await call('POST', '/api/routine/supply/targets', body);
			supplyForm = null;
			return 'Target saved.';
		});
	const setSupplyActive = (id: string, active: boolean) =>
		act(async () => {
			await call('PATCH', `/api/routine/supply/targets/${encodeURIComponent(id)}`, { active });
			return active ? 'Target switched on.' : 'Target switched off.';
		});
	const saveSupplyCount = (id: string) =>
		act(async () => {
			await call('PATCH', `/api/routine/supply/targets/${encodeURIComponent(id)}`, { count: counts[id] });
			delete counts[id];
			return 'Count saved.';
		});

	const fmtTime = (iso: string | null) =>
		iso ? new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Chicago' }).toLowerCase() : '';
	const countsLine = (r: { created: number; redated: number; toHolding: number; skipped: number }) =>
		`${r.created} created, ${r.redated} rolled over, ${r.toHolding} to holding, ${r.skipped} already there`;
	const statusMeta = (s: string) => LIST_STATUS_META[s as ListStatus] ?? { label: s, color: 'var(--color-tron-text-secondary)' };

	const card = 'rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-4';
	const h3 = 'text-sm font-semibold uppercase tracking-wide text-[var(--color-tron-text-secondary)]';
	const muted = 'text-sm text-[var(--color-tron-text-secondary)]';
	const btn =
		'min-h-[36px] rounded-lg border border-[var(--color-tron-border)] px-3 py-1.5 text-sm font-medium text-[var(--color-tron-text-secondary)] hover:border-[var(--color-tron-cyan)] hover:text-[var(--color-tron-cyan)] disabled:opacity-40';
	const primary =
		'min-h-[40px] rounded-lg border border-[var(--color-tron-cyan)] px-4 py-2 text-sm font-semibold text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/10 disabled:opacity-40';
	const input =
		'min-h-[36px] rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-primary)] px-2 py-1.5 text-sm text-[var(--color-tron-text-primary)]';
	const pill = 'rounded-full border px-2 py-0.5 text-xs font-medium';
	const label = 'flex flex-col gap-1 text-xs text-[var(--color-tron-text-secondary)]';
	const skeleton = 'h-10 animate-pulse rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-primary)]';
</script>

<svelte:head><title>Routine Work</title></svelte:head>

<div class="mx-auto max-w-3xl space-y-5">
	<div class="flex flex-wrap items-center justify-between gap-3">
		<h2 class="tron-text-primary text-2xl font-bold">Routine Work</h2>
		<a class={btn} href="/list">Back To My List</a>
	</div>

	<nav class="flex gap-2" aria-label="Routine Kind">
		{#each KINDS as k (k.key)}
			<a
				class={btn}
				style={k.key === kind ? 'color:var(--color-tron-cyan);border-color:var(--color-tron-cyan)' : ''}
				aria-current={k.key === kind ? 'page' : undefined}
				href={`/list/routine?kind=${k.key}`}>{k.label}</a
			>
		{/each}
	</nav>

	{#if error}
		<p class="rounded-lg border border-[var(--color-tron-red)] px-3 py-2 text-sm text-[var(--color-tron-red)]" role="alert">{error}</p>
	{/if}
	{#if notice}
		<p class="rounded-lg border border-[var(--color-tron-border)] px-3 py-2 text-sm text-[var(--color-tron-text-primary)]" role="status">{notice}</p>
	{/if}

	{#if data.loadError}
		<section class={card}>
			<p class="text-sm text-[var(--color-tron-red)]" role="alert">Could not load the roster. Try again.</p>
			<button class="{btn} mt-3" onclick={refresh} disabled={refreshing}>{refreshing ? 'Loading…' : 'Try Again'}</button>
		</section>
	{:else if loading}
		{#each [3, 4, 2] as rows, i (i)}
			<section class={card} aria-busy="true" aria-label="Loading">
				<div class="h-4 w-32 animate-pulse rounded bg-[var(--color-tron-bg-primary)]"></div>
				<div class="mt-3 space-y-2">
					{#each Array(rows) as _, j (j)}<div class={skeleton}></div>{/each}
				</div>
			</section>
		{/each}
	{:else}
		<!-- Today -->
		<section class={card}>
			<div class="flex flex-wrap items-start justify-between gap-3">
				<div class="space-y-1">
					<h3 class={h3}>Today · {data.today}</h3>
					{#if data.run}
						<p class="text-sm text-[var(--color-tron-text-primary)]">
							Run at {fmtTime(data.run.lastRanAt)}{data.run.lastBy ? ` by ${data.run.lastBy}` : ''} — {countsLine(data.run)}
						</p>
						{#if data.run.runs > 1}<p class={muted}>{data.run.runs} runs today.</p>{/if}
					{:else}
						<p class="text-sm text-[var(--color-tron-text-primary)]">Today's run has not happened.</p>
					{/if}
					{#if lastResult && lastResult.kind === kind}
						<p class={muted}>This run: {countsLine(lastResult)}.</p>
					{/if}
					{#each (lastResult?.kind === kind ? lastResult.errors : null) ?? data.run?.errors ?? [] as e}
						<p class="text-sm text-[var(--color-tron-red)]">{e}</p>
					{/each}
				</div>
				{#if data.canGenerate}
					<button class={primary} onclick={generate} disabled={busy}>{busy ? 'Working…' : 'Generate Today'}</button>
				{/if}
			</div>

			<div class="mt-4 space-y-3">
				{#if itemCount === 0}
					<p class={muted}>{data.run ? 'Nothing is scheduled today.' : 'No routine items for today yet.'}</p>
				{/if}
				{#each data.groups as g (g.userId ?? 'holding')}
					<div>
						<p class="text-sm font-semibold text-[var(--color-tron-text-primary)]">
							{#if g.userId}
								<a class="hover:text-[var(--color-tron-cyan)]" href={`/list/person/${g.userId}`}>{g.username}</a>
							{:else}
								<a class="hover:text-[var(--color-tron-cyan)]" href="/list/holding">Holding</a>
							{/if}
							<span class="font-normal text-[var(--color-tron-text-secondary)]">· {g.items.length}</span>
						</p>
						<ul class="mt-1 space-y-1">
							{#each g.items as item (item.id)}
								{@const meta = statusMeta(item.listStatus)}
								<li class="flex items-center justify-between gap-2 rounded border border-[var(--color-tron-border)] px-3 py-2 text-sm">
									<span class="min-w-0 text-[var(--color-tron-text-primary)]">
										{#if item.trackingNumber}<span class="text-[var(--color-tron-text-secondary)]">{item.trackingNumber}</span>{/if}
										{item.title}
									</span>
									<span class={pill} style={`color:${meta.color};border-color:${meta.color}`}>{meta.label}</span>
								</li>
							{/each}
						</ul>
					</div>
				{/each}
			</div>
		</section>

		<!-- Maintenance: open items with their checklists -->
		{#if kind === 'pm' && data.pm}
			<section class={card}>
				<h3 class={h3}>Open Maintenance</h3>
				{#if data.pm.openItems.length === 0}
					<p class="mt-2 {muted}">No maintenance is open.</p>
				{/if}
				<ul class="mt-2 space-y-3">
					{#each data.pm.openItems as item (item.id)}
						{@const rs = resultsFor(item)}
						<li class="rounded border border-[var(--color-tron-border)] p-3">
							<div class="flex flex-wrap items-center justify-between gap-2 text-sm">
								<span class="font-medium text-[var(--color-tron-text-primary)]">
									{#if item.trackingNumber}<span class="font-normal text-[var(--color-tron-text-secondary)]">{item.trackingNumber}</span>{/if}
									{item.title}
								</span>
								<span class="text-[var(--color-tron-text-secondary)]">{item.assignee ?? 'Holding'} · {item.occurrenceDate}</span>
							</div>
							{#if item.checklist.length}
								<ul class="mt-2 space-y-2">
									{#each item.checklist as c, ci (c._id)}
										<li class="flex flex-wrap items-center gap-2 text-sm text-[var(--color-tron-text-primary)]">
											<label class="flex min-h-[36px] flex-1 items-center gap-2">
												<input type="checkbox" bind:checked={rs[ci].done} disabled={!data.canGenerate} />
												{c.text}
											</label>
											{#if c.requiresValue}
												<input class="{input} w-28" type="text" aria-label={`Value For ${c.text}`} bind:value={rs[ci].value} disabled={!data.canGenerate} />
												{#if c.unit}<span class="text-[var(--color-tron-text-secondary)]">{c.unit}</span>{/if}
											{/if}
										</li>
									{/each}
								</ul>
							{/if}
							{#if data.canGenerate}
								<div class="mt-3 flex flex-wrap items-center gap-2">
									<input class="{input} min-w-[8rem] flex-1" type="text" maxlength="500" placeholder="Notes" bind:value={signOffNotes[item.id]} />
									{#if item.checklist.length}
										<button class={btn} onclick={() => saveChecklist(item.id)} disabled={busy}>Save Checklist</button>
									{/if}
									<button class={primary} onclick={() => signOff(item.id)} disabled={busy}>Sign Off</button>
								</div>
							{/if}
						</li>
					{/each}
				</ul>
			</section>
		{/if}

		<!-- Roster -->
		<section class={card}>
			<h3 class={h3}>{kindMeta.label} Roster</h3>
			{#if !roster}
				<p class="mt-2 text-sm text-[var(--color-tron-text-primary)]">
					No roster yet. Until one exists, unassigned {kindMeta.noun} goes to the holding list.
				</p>
				{#if data.canEdit}
					<button class="{primary} mt-3" onclick={createRoster} disabled={busy}>Create Roster</button>
				{/if}
			{:else}
				<p class="mt-1 {muted}">
					{#if roster.nextUp.length}Next up: {roster.nextUp.join(', then ')}.{:else if roster.members.length}Everyone is away or inactive today; unassigned {kindMeta.noun} goes to holding.{:else}Nobody is on the roster; unassigned {kindMeta.noun} goes to holding.{/if}
				</p>
				<ol class="mt-3 space-y-1">
					{#each roster.members as m, i (m._id)}
						{@const f = fairnessById.get(m._id)}
						<li
							class="flex flex-wrap items-center justify-between gap-2 rounded border px-3 py-2 {dropIndex === i && dragIndex !== null && dragIndex !== i
								? 'border-[var(--color-tron-cyan)]'
								: 'border-[var(--color-tron-border)]'} {dragIndex === i ? 'opacity-50' : ''}"
							draggable={data.canEdit && !busy}
							ondragstart={(e) => dragStart(e, i)}
							ondragover={(e) => dragOver(e, i)}
							ondrop={(e) => drop(e, i)}
							ondragend={dragEnd}
						>
							<div class="flex min-w-0 flex-wrap items-center gap-2 text-sm">
								{#if data.canEdit}<span class="cursor-grab select-none text-[var(--color-tron-text-secondary)]" aria-hidden="true" title="Drag To Reorder">⠿</span>{/if}
								<span class="w-5 text-[var(--color-tron-text-secondary)]">{i + 1}.</span>
								<span class="font-medium text-[var(--color-tron-text-primary)]">{m.displayName ?? m.username}</span>
								{#if m.displayName}<span class="text-[var(--color-tron-text-secondary)]">{m.username}</span>{/if}
								{#if roster.nextUpId === m._id}
									<span class={pill} style="color:var(--color-tron-cyan);border-color:var(--color-tron-cyan)">next</span>
								{/if}
								{#if m.awayToday}
									<span class={pill} style="color:var(--color-tron-text-secondary);border-color:var(--color-tron-border)">away until {m.awayUntil}</span>
								{/if}
								{#if !m.isActive}
									<span class={pill} style="color:var(--color-tron-red);border-color:var(--color-tron-red)">inactive</span>
								{/if}
							</div>
							<div class="flex items-center gap-2">
								<span class="text-sm tabular-nums text-[var(--color-tron-text-secondary)]" title="Assigned / Done / Open In The Last 28 Days">
									{f?.assigned28 ?? 0} / {f?.done28 ?? 0} / {f?.open ?? 0}
								</span>
								{#if data.canEdit}
									<button class={btn} onclick={() => move(i, -1)} disabled={busy || i === 0} aria-label={`Move ${m.username} Up`}>↑</button>
									<button class={btn} onclick={() => move(i, 1)} disabled={busy || i === roster.members.length - 1} aria-label={`Move ${m.username} Down`}>↓</button>
									{#if !m.awayToday}
										<button class={btn} onclick={() => markAwayToday(m._id)} disabled={busy}>Away Today</button>
									{/if}
									<button class={btn} onclick={() => removeMember(m._id)} disabled={busy}>Remove</button>
								{/if}
							</div>
						</li>
					{/each}
				</ol>
				{#if data.canEdit}
					<div class="mt-3 flex flex-wrap items-center gap-2">
						<select class={input} bind:value={addUserId} aria-label="Person To Add">
							<option value="">Add Person…</option>
							{#each data.candidates as c (c._id)}
								<option value={c._id}>{c.displayName ? `${c.displayName} (${c.username})` : c.username}</option>
							{/each}
						</select>
						<button class={btn} onclick={addMember} disabled={busy || !addUserId}>Add</button>
					</div>
				{/if}
			{/if}
		</section>

		<!-- Away -->
		{#if roster}
			<section class={card}>
				<h3 class={h3}>Away</h3>
				{#if roster.away.length === 0}
					<p class="mt-2 {muted}">Nobody is marked away.</p>
				{:else}
					<ul class="mt-2 space-y-1">
						{#each roster.away as a (a._id)}
							<li class="flex flex-wrap items-center justify-between gap-2 rounded border border-[var(--color-tron-border)] px-3 py-2 text-sm">
								<span class="text-[var(--color-tron-text-primary)]">
									{a.username} · {a.from === a.to ? a.from : `${a.from} to ${a.to}`}
									{#if a.note}<span class="text-[var(--color-tron-text-secondary)]"> · {a.note}</span>{/if}
								</span>
								{#if data.canEdit}
									<button class={btn} onclick={() => removeAway(a._id)} disabled={busy}>Delete</button>
								{/if}
							</li>
						{/each}
					</ul>
				{/if}
				{#if data.canEdit && roster.members.length}
					<div class="mt-3 flex flex-wrap items-end gap-2">
						<label class={label}>
							Person
							<select class={input} bind:value={awayUserId}>
								<option value="">Choose…</option>
								{#each roster.members as m (m._id)}<option value={m._id}>{m.username}</option>{/each}
							</select>
						</label>
						<label class={label}>
							From
							<input class={input} type="date" bind:value={awayFrom} />
						</label>
						<label class={label}>
							To
							<input class={input} type="date" bind:value={awayTo} min={awayFrom} />
						</label>
						<label class="{label} min-w-[8rem] flex-1">
							Note
							<input class={input} type="text" maxlength="200" bind:value={awayNote} />
						</label>
						<button class={btn} onclick={addAway} disabled={busy || !awayUserId || !awayFrom}>Add Away Period</button>
					</div>
				{/if}
			</section>
		{/if}

		<!-- Schedules -->
		{#if kind === 'cleaning' && data.canSeeCleaning}
			<section class={card}>
				<h3 class={h3}>Schedules</h3>
				<p class="mt-2 text-sm">
					<a class="text-[var(--color-tron-cyan)] hover:underline" href="/spu/cleaning">Edit Areas And Schedules</a>
				</p>
				<p class="mt-2 text-sm">
					<a class="text-[var(--color-tron-cyan)] hover:underline" href="/list/routine/stations">Stations, Checklists And Photos</a>
				</p>
			</section>
		{/if}

		{#if kind === 'pm' && data.pm}
			<section class={card}>
				<div class="flex flex-wrap items-center justify-between gap-2">
					<h3 class={h3}>Maintenance Schedules</h3>
					{#if data.canEdit && !pmForm}<button class={btn} onclick={newPm} disabled={busy}>Add Schedule</button>{/if}
				</div>
				{#if data.pm.schedules.length === 0}
					<p class="mt-2 {muted}">No maintenance schedules yet.</p>
				{/if}
				<ul class="mt-2 space-y-1">
					{#each data.pm.schedules as s (s.id)}
						<li class="rounded border border-[var(--color-tron-border)] px-3 py-2 text-sm">
							<div class="flex flex-wrap items-center justify-between gap-2">
								<span class="font-medium text-[var(--color-tron-text-primary)]">{s.title}{s.target.name ? ` — ${s.target.name}` : ''}</span>
								<span class="flex items-center gap-2">
									{#if s.dueToday}<span class={pill} style="color:var(--color-tron-cyan);border-color:var(--color-tron-cyan)">due</span>{/if}
									{#if data.canEdit}
										<button class={btn} onclick={() => editPm(s)} disabled={busy}>Edit</button>
										<button class={btn} onclick={() => retirePm(s.id)} disabled={busy}>Retire</button>
									{/if}
								</span>
							</div>
							<p class="text-[var(--color-tron-text-secondary)]">
								{s.triggerText} · {s.statusText}{s.assignedTo ? ` · ${s.assignedTo.username}` : ''}{s.checklist.length ? ` · checklist ${s.checklist.length}` : ''}
							</p>
							{#if s.trigger.kind === 'usage' && s.trigger.counter === 'manual' && data.canGenerate}
								<div class="mt-2 flex flex-wrap items-center gap-2">
									<input class="{input} w-28" type="number" min="0" aria-label="Counter Reading" placeholder={String(s.trigger.currentCount ?? 0)} bind:value={counts[s.id]} />
									<button class={btn} onclick={() => saveCount(s.id)} disabled={busy || counts[s.id] === undefined || counts[s.id] === ''}>Save Counter</button>
								</div>
							{/if}
						</li>
					{/each}
				</ul>

				{#if pmForm}
					{@const f = pmForm}
					<form class="mt-4 space-y-3 rounded border border-[var(--color-tron-border)] p-3" onsubmit={(e) => { e.preventDefault(); savePm(); }}>
						<h4 class={h3}>{f.id ? 'Edit Schedule' : 'New Schedule'}</h4>
						<label class={label}>Title<input class={input} type="text" maxlength="160" required bind:value={f.title} /></label>
						<label class={label}>Instructions<textarea class={input} rows="2" maxlength="2000" bind:value={f.instructions}></textarea></label>
						<div class="flex flex-wrap gap-2">
							<label class={label}>
								Target
								<select class={input} bind:value={f.targetType} onchange={() => { f.targetId = ''; }}>
									<option value="equipment">Equipment</option>
									<option value="area">Area</option>
									<option value="spu">SPU</option>
									<option value="other">Other</option>
								</select>
							</label>
							{#if f.targetType === 'equipment'}
								<label class="{label} flex-1">
									Equipment
									<select class={input} bind:value={f.targetId} required>
										<option value="">Choose…</option>
										{#each data.pmOptions?.equipment ?? [] as e (e._id)}<option value={e._id}>{e.name}{e.equipmentType ? ` (${e.equipmentType})` : ''}</option>{/each}
									</select>
								</label>
							{:else if f.targetType === 'area'}
								<label class="{label} flex-1">
									Area
									<select class={input} bind:value={f.targetId} required>
										<option value="">Choose…</option>
										{#each data.pmOptions?.areas ?? [] as a (a._id)}<option value={a._id}>{a.name}</option>{/each}
									</select>
								</label>
							{:else if f.targetType === 'spu'}
								<label class="{label} flex-1">SPU UDI Or Barcode<input class={input} type="text" required bind:value={f.targetId} /></label>
							{:else}
								<label class="{label} flex-1">Name<input class={input} type="text" maxlength="160" bind:value={f.targetName} /></label>
							{/if}
						</div>
						<div class="flex flex-wrap gap-2">
							<label class={label}>
								Trigger
								<select class={input} bind:value={f.triggerKind}>
									<option value="calendar">Calendar</option>
									<option value="usage">Usage Counter</option>
									<option value="calibration_due">Calibration Due</option>
								</select>
							</label>
							{#if f.triggerKind === 'calendar'}
								<label class={label}>
									Frequency
									<select class={input} bind:value={f.freqKind}>
										<option value="daily">Every N Days</option>
										<option value="weekly">Weekly</option>
										<option value="monthly">Monthly</option>
									</select>
								</label>
								<label class={label}>Interval<input class="{input} w-20" type="number" min="1" bind:value={f.interval} /></label>
								{#if f.freqKind === 'monthly'}
									<label class={label}>Day Of Month<input class="{input} w-20" type="number" min="1" max="31" bind:value={f.dayOfMonth} /></label>
								{/if}
								<label class={label}>Start Date<input class={input} type="date" bind:value={f.startDate} /></label>
							{:else if f.triggerKind === 'usage'}
								<label class={label}>
									Counter
									<select class={input} bind:value={f.counter}>
										<option value="equipment.usageLog">Equipment Usage Log</option>
										<option value="manual">Manual</option>
									</select>
								</label>
								<label class={label}>Every (uses)<input class="{input} w-24" type="number" min="1" bind:value={f.every} /></label>
								{#if f.counter === 'manual'}
									<label class={label}>Counter Reading<input class="{input} w-24" type="number" min="0" bind:value={f.currentCount} /></label>
								{/if}
							{:else}
								<label class={label}>Lead (days)<input class="{input} w-24" type="number" min="0" bind:value={f.leadDays} /></label>
								<label class={label}>Interval (days)<input class="{input} w-24" type="number" min="1" bind:value={f.intervalDays} /></label>
							{/if}
						</div>
						{#if f.triggerKind === 'calendar' && f.freqKind === 'weekly'}
							<div class="flex flex-wrap gap-1">
								{#each DAYS as d, di (d)}
									<button
										type="button"
										class={btn}
										style={f.daysOfWeek.includes(di) ? 'color:var(--color-tron-cyan);border-color:var(--color-tron-cyan)' : ''}
										aria-pressed={f.daysOfWeek.includes(di)}
										onclick={() => toggleDay(di)}>{d}</button
									>
								{/each}
							</div>
						{/if}
						<label class={label}>
							Fixed Person
							<select class={input} bind:value={f.assignedToId}>
								<option value="">Roster</option>
								{#each data.people as u (u._id)}<option value={u._id}>{u.displayName ? `${u.displayName} (${u.username})` : u.username}</option>{/each}
							</select>
						</label>
						<div class="space-y-2">
							<p class={label}>Checklist</p>
							{#each f.checklist as c, ci (ci)}
								<div class="flex flex-wrap items-center gap-2">
									<input class="{input} min-w-[8rem] flex-1" type="text" maxlength="200" aria-label="Checklist Line" bind:value={c.text} />
									<label class="flex items-center gap-1 text-xs text-[var(--color-tron-text-secondary)]"><input type="checkbox" bind:checked={c.requiresValue} />Value</label>
									{#if c.requiresValue}<input class="{input} w-20" type="text" maxlength="20" placeholder="Unit" bind:value={c.unit} />{/if}
									<button type="button" class={btn} onclick={() => f.checklist.splice(ci, 1)}>Remove</button>
								</div>
							{/each}
							<button type="button" class={btn} onclick={() => f.checklist.push({ text: '', requiresValue: false, unit: '' })}>Add Line</button>
						</div>
						<div class="flex gap-2">
							<button class={primary} type="submit" disabled={busy || !f.title.trim()}>{busy ? 'Saving…' : 'Save Schedule'}</button>
							<button class={btn} type="button" onclick={() => (pmForm = null)} disabled={busy}>Cancel</button>
						</div>
					</form>
				{/if}
			</section>

			<section class={card}>
				<h3 class={h3}>Recent Sign-Offs</h3>
				{#if data.pm.history.length === 0}
					<p class="mt-2 {muted}">Nothing recorded yet.</p>
				{/if}
				<ul class="mt-2 space-y-1">
					{#each data.pm.history as r (r.id)}
						<li class="rounded border border-[var(--color-tron-border)] px-3 py-2 text-sm">
							<span class="text-[var(--color-tron-text-primary)]">{r.title}</span>
							<span class="text-[var(--color-tron-text-secondary)]">
								· {r.dueDate} · {r.status}{r.by ? ` by ${r.by}` : ''}{r.wrote.length ? ` · wrote ${r.wrote.join(', ')}` : ''}{r.notes ? ` · ${r.notes}` : ''}
							</span>
						</li>
					{/each}
				</ul>
			</section>
		{/if}

		{#if kind === 'supply' && data.supply}
			<section class={card}>
				<div class="flex flex-wrap items-center justify-between gap-2">
					<h3 class={h3}>Supply Targets</h3>
					{#if data.canEdit && !supplyForm}<button class={btn} onclick={newSupply} disabled={busy}>Add Target</button>{/if}
				</div>
				{#if data.supply.targets.length === 0}
					<p class="mt-2 {muted}">No supply targets yet.</p>
				{/if}
				<ul class="mt-2 space-y-1">
					{#each data.supply.targets as t (t.id)}
						<li class="rounded border border-[var(--color-tron-border)] px-3 py-2 text-sm {t.active ? '' : 'opacity-60'}">
							<div class="flex flex-wrap items-center justify-between gap-2">
								<span class="font-medium text-[var(--color-tron-text-primary)]">{t.name}</span>
								<span class="flex items-center gap-2">
									{#if !t.active}<span class={pill} style="color:var(--color-tron-text-secondary);border-color:var(--color-tron-border)">off</span>{/if}
									{#if t.below}<span class={pill} style="color:var(--color-tron-red);border-color:var(--color-tron-red)">below reorder point</span>{/if}
									{#if data.canEdit}
										<button class={btn} onclick={() => editSupply(t)} disabled={busy}>Edit</button>
										<button class={btn} onclick={() => setSupplyActive(t.id, !t.active)} disabled={busy}>{t.active ? 'Switch Off' : 'Switch On'}</button>
									{/if}
								</span>
							</div>
							<p class="text-[var(--color-tron-text-secondary)]">
								On hand {t.actual ?? '—'} · reorder below {t.reorderPoint} · target {t.target} · batch {t.batchSize}
								{#if t.openItem}· open item {t.openItem.trackingNumber ?? ''} ({t.openItem.assignee ?? 'holding'}){/if}
							</p>
							{#if t.metricKind === 'manual' && t.active && data.canGenerate}
								<div class="mt-2 flex flex-wrap items-center gap-2">
									<input class="{input} w-28" type="number" min="0" aria-label="Count On Hand" placeholder={String(t.actual ?? 0)} bind:value={counts[t.id]} />
									<button class={btn} onclick={() => saveSupplyCount(t.id)} disabled={busy || counts[t.id] === undefined || counts[t.id] === ''}>Save Count</button>
								</div>
							{/if}
						</li>
					{/each}
				</ul>

				{#if supplyForm}
					{@const f = supplyForm}
					<form class="mt-4 space-y-3 rounded border border-[var(--color-tron-border)] p-3" onsubmit={(e) => { e.preventDefault(); saveSupply(); }}>
						<h4 class={h3}>{f.id ? 'Edit Target' : 'New Target'}</h4>
						<label class={label}>Name<input class={input} type="text" maxlength="160" required bind:value={f.name} /></label>
						<div class="flex flex-wrap gap-2">
							<label class={label}>
								Counted By
								<select class={input} bind:value={f.metricKind}>
									<option value="manual">Hand Count</option>
									<option value="part_stock">Part Stock</option>
									{#if f.metricKind !== 'manual' && f.metricKind !== 'part_stock'}<option value={f.metricKind}>{f.metricKind}</option>{/if}
								</select>
							</label>
							{#if f.metricKind === 'manual'}
								<label class={label}>On Hand<input class="{input} w-24" type="number" min="0" bind:value={f.value} /></label>
							{:else if f.metricKind === 'part_stock'}
								<label class="{label} flex-1">
									Part
									<select class={input} bind:value={f.partId} required>
										<option value="">Choose…</option>
										{#each data.parts as p (p._id)}<option value={p._id}>{p.label}</option>{/each}
									</select>
								</label>
							{/if}
							<label class={label}>Reorder Below<input class="{input} w-24" type="number" min="0" bind:value={f.reorderPoint} /></label>
							<label class={label}>Target<input class="{input} w-24" type="number" min="0" bind:value={f.target} /></label>
							<label class={label}>Batch<input class="{input} w-24" type="number" min="0" bind:value={f.batchSize} /></label>
						</div>
						<label class={label}>Notes<input class={input} type="text" maxlength="1000" bind:value={f.notes} /></label>
						<div class="flex gap-2">
							<button class={primary} type="submit" disabled={busy || !f.name.trim()}>{busy ? 'Saving…' : 'Save Target'}</button>
							<button class={btn} type="button" onclick={() => (supplyForm = null)} disabled={busy}>Cancel</button>
						</div>
					</form>
				{/if}
			</section>
		{/if}
	{/if}
</div>

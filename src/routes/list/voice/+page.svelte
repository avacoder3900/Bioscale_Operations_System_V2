<script lang="ts">
	import { goto, invalidateAll } from '$app/navigation';

	let { data } = $props();

	type Memo = (typeof data.memos)[number];
	type Row = (typeof data.metrics.rows)[number];

	const KIND_LABEL: Record<string, string> = { spike: 'Spike', meeting: 'Meeting', eod: 'EOD', experiment: 'Experiment', unsorted: 'Unsorted' };
	const KIND_COLOR: Record<string, string> = {
		spike: 'var(--color-tron-cyan)',
		meeting: 'var(--color-tron-purple, #a78bfa)',
		eod: 'var(--color-tron-green, #34d399)',
		experiment: 'var(--color-tron-text-secondary)',
		unsorted: 'var(--color-tron-orange, #f59e0b)'
	};
	const FILTERS = [
		{ id: 'all', label: 'All', test: (_: Memo) => true },
		{ id: 'person', label: 'Needs A Person', test: (m: Memo) => m.needsPerson },
		{ id: 'unsorted', label: 'Unsorted', test: (m: Memo) => m.kind === 'unsorted' },
		{ id: 'failed', label: 'Failed', test: (m: Memo) => m.effects.status === 'failed' },
		{ id: 'edited', label: 'Edited', test: (m: Memo) => m.staleAfterEffects },
		{ id: 'spike', label: 'Spike', test: (m: Memo) => m.kind === 'spike' },
		{ id: 'meeting', label: 'Meeting', test: (m: Memo) => m.kind === 'meeting' },
		{ id: 'eod', label: 'EOD', test: (m: Memo) => m.kind === 'eod' }
	];

	let filter = $state('all');
	const shown = $derived(data.memos.filter(FILTERS.find((f) => f.id === filter)?.test ?? (() => true)));
	const count = (id: string) => data.memos.filter(FILTERS.find((f) => f.id === id)!.test).length;

	let busy = $state<string | null>(null);
	let error = $state<string | null>(null);
	let openId = $state<string | null>(null);
	let detail = $state<Record<string, { transcript: string; revisions: any[] }>>({});
	let refile = $state<Record<string, { kind: string; speakerId: string }>>({});

	async function api(path: string, body?: unknown, method = 'POST') {
		const res = await fetch(path, {
			method,
			headers: body === undefined ? undefined : { 'content-type': 'application/json' },
			body: body === undefined ? undefined : JSON.stringify(body)
		});
		const out = await res.json().catch(() => ({}));
		if (!res.ok) throw new Error(out?.error ?? out?.message ?? `Request failed (${res.status})`);
		return out;
	}

	async function act(key: string, run: () => Promise<unknown>) {
		busy = key;
		error = null;
		try {
			await run();
			await invalidateAll();
		} catch (e: any) {
			error = e?.message ?? 'Something went wrong';
		} finally {
			busy = null;
		}
	}

	async function toggle(m: Memo) {
		if (openId === m.id) {
			openId = null;
			return;
		}
		openId = m.id;
		if (!detail[m.id]) {
			try {
				const out = await api(`/api/list-voice/memos/${m.id}`, undefined, 'GET');
				detail[m.id] = { transcript: out.memo.transcript, revisions: out.memo.revisions ?? [] };
			} catch (e: any) {
				error = e?.message ?? 'Could not load the note';
			}
		}
	}

	const refileOf = (m: Memo) =>
		refile[m.id] ?? { kind: m.kind === 'unsorted' || m.kind === 'experiment' ? 'spike' : m.kind, speakerId: m.needsPerson ? '' : (m.speakerId ?? '') };
	const setRefile = (m: Memo, patch: Partial<{ kind: string; speakerId: string }>) => (refile[m.id] = { ...refileOf(m), ...patch });
	const doRefile = (m: Memo) =>
		act(`refile:${m.id}`, async () => {
			const r = refileOf(m);
			await api(`/api/list-voice/memos/${m.id}/refile`, { kind: r.kind, speakerId: r.speakerId || undefined });
			delete refile[m.id];
		});
	const doRerun = (m: Memo) => act(`rerun:${m.id}`, () => api(`/api/list-voice/memos/${m.id}/rerun`, {}));
	const decide = (m: Memo, p: Memo['effects']['pending'][number], decision: 'confirm' | 'reject') =>
		act(`op:${m.id}:${p.index}`, async () => {
			const out = await api(`/api/list-voice/proposals/${p.kanbanMemoId}`, { decisions: [{ index: p.index, decision }] });
			const failed = (out.results ?? []).find((r: { error?: string }) => r.error);
			if (failed) throw new Error(failed.error);
		});
	const mayDecide = (m: Memo, p: Memo['effects']['pending'][number]) =>
		(p.state === 'pending' || p.state === 'failed') && (data.isAdmin || m.speakerId === data.userId || p.ownerId === data.userId);

	function effectLine(m: Memo): string {
		const e = m.effects;
		if (e.status === 'failed') return e.attempts >= 3 ? `Failed — Retry. ${e.error ?? ''}` : `Failed, will retry: ${e.error ?? ''}`;
		if (e.status === 'pending' || e.status === 'running') return 'Working…';
		if (m.kind === 'unsorted') return 'Unsorted';
		if (m.needsPerson && m.kind === 'eod') return 'Whose end of day is this?';
		return e.message ?? 'Stored';
	}

	const when = (d: string) =>
		new Date(d).toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
	const dayLabel = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'numeric', day: 'numeric' });
	const mins = (n: number, est: boolean) => `${est ? '~' : ''}${n.toFixed(1)}`;

	// Metrics: sortable by any column, no score and no rank.
	const COLS: { id: string; label: string; get: (r: Row) => number | string }[] = [
		{ id: 'name', label: 'Person', get: (r) => r.user.name },
		{ id: 'notes', label: 'Notes', get: (r) => r.notes },
		{ id: 'minutes', label: 'Minutes', get: (r) => r.minutes },
		{ id: 'words', label: 'Words', get: (r) => r.words },
		{ id: 'tasksCreated', label: 'Tasks Created', get: (r) => r.tasksCreated },
		{ id: 'eodDays', label: 'EOD Days', get: (r) => r.eodDays },
		{ id: 'medianWords', label: 'Median Words', get: (r) => r.medianWords },
		{ id: 'kept', label: 'Kept', get: (r) => r.kept },
		{ id: 'short', label: 'Short', get: (r) => r.short },
		{ id: 'duplicates', label: 'Duplicates', get: (r) => r.duplicates }
	];
	let sortBy = $state('name');
	let sortDir = $state<1 | -1>(1);
	const rows = $derived.by(() => {
		const col = COLS.find((c) => c.id === sortBy) ?? COLS[0];
		return [...data.metrics.rows].sort((a, b) => {
			const x = col.get(a);
			const y = col.get(b);
			return (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y))) * sortDir;
		});
	});
	function sort(id: string) {
		if (sortBy === id) sortDir = sortDir === 1 ? -1 : 1;
		else {
			sortBy = id;
			sortDir = id === 'name' ? 1 : -1;
		}
	}
	let cell = $state<string | null>(null);
	const notesOf = (r: Row) => data.memos.filter((m: Memo) => r.memoIds.includes(m.id));

	// Dev panel
	let sim = $state({ title: '', transcript: '', durationSec: '' });
	let simResult = $state<string | null>(null);
	const simulate = () =>
		act('simulate', async () => {
			simResult = null;
			const out = await api('/api/list-voice/simulate', {
				title: sim.title,
				transcript: sim.transcript,
				durationSec: sim.durationSec === '' ? undefined : Number(sim.durationSec)
			});
			simResult = `${out.outcome}${out.effect ? ` · ${out.effect.status}: ${out.effect.message}` : ''}`;
		});

	// Add A Meeting (hub PRD 14 C3): a transcript pasted in takes the same path as a recorded meeting.
	// svelte-ignore state_referenced_locally
	let meeting = $state({ title: '', date: data.today as string, transcript: '' });
	const meetingWords = $derived(meeting.transcript.trim() ? meeting.transcript.trim().split(/\s+/).length : 0);
	async function addMeeting() {
		if (busy) return;
		busy = 'meeting';
		error = null;
		try {
			const out = await api('/api/list-voice/meetings', meeting);
			await goto(`/list/voice/meeting/${out.memoId}`);
		} catch (e: any) {
			error = e?.message ?? 'Something went wrong';
		} finally {
			busy = null;
		}
	}

	const tabHref = (t: string) => `?tab=${t}${data.isThisWeek ? '' : `&week=${data.monday}`}`;
	const weekHref = (w: string) => `?tab=${data.tab}&week=${w}`;
	const btn =
		'rounded-lg border border-[var(--color-tron-border)] px-3 py-1.5 text-sm font-medium text-[var(--color-tron-text-secondary)] hover:border-[var(--color-tron-cyan)] hover:text-[var(--color-tron-cyan)] disabled:opacity-40';
	const input =
		'w-full rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-primary)] px-3 py-2 text-sm text-[var(--color-tron-text-primary)]';
	const th = 'px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide text-[var(--color-tron-text-secondary)] whitespace-nowrap';
	const td = 'px-3 py-2 text-sm text-[var(--color-tron-text-primary)] whitespace-nowrap';
	const muted = 'text-[var(--color-tron-text-secondary)]';
</script>

<svelte:head><title>Voice Notes</title></svelte:head>

<div class="space-y-4">
	<div class="flex flex-wrap items-center justify-between gap-2">
		<h2 class="tron-text-primary text-2xl font-bold">Voice Notes</h2>
		<p class="text-sm" style="color: var(--color-tron-orange, #f59e0b);">⚠ Don't Say Patient Names In Voice Notes</p>
	</div>

	<nav class="flex gap-2" aria-label="Voice Sections">
		{#each [['inbox', 'Inbox'], ['metrics', 'Metrics'], ['checkin', 'Check-In']] as [id, label] (id)}
			<a
				href={tabHref(id)}
				class={btn}
				style={data.tab === id ? 'border-color: var(--color-tron-cyan); color: var(--color-tron-cyan);' : ''}
				aria-current={data.tab === id ? 'page' : undefined}>{label}</a
			>
		{/each}
		<a href="/list/voice/journal" class={btn}>Journal</a>
	</nav>

	{#if error}
		<p class="text-sm" style="color: var(--color-tron-red);" role="alert">{error}</p>
	{/if}

	{#if data.tab === 'inbox'}
		{#if data.canSimulate}
			<section class="space-y-2 rounded-lg border border-dashed border-[var(--color-tron-border)] p-3">
				<h3 class="text-sm font-semibold text-[var(--color-tron-text-primary)]">Simulate A Note</h3>
				<input class={input} placeholder="Title" bind:value={sim.title} />
				<textarea class={input} rows="3" placeholder="Transcript" bind:value={sim.transcript}></textarea>
				<div class="flex flex-wrap items-center gap-2">
					<input class={`${input} max-w-[10rem]`} type="number" min="0" placeholder="Duration (s)" bind:value={sim.durationSec} />
					<button type="button" class={btn} disabled={busy === 'simulate' || (!sim.title.trim() && !sim.transcript.trim())} onclick={simulate}>
						{busy === 'simulate' ? 'Sending…' : 'Send'}
					</button>
					{#if simResult}<span class={`text-sm ${muted}`} role="status">{simResult}</span>{/if}
				</div>
			</section>
		{/if}

		{#if data.canWrite}
			<details class="rounded-lg border border-[var(--color-tron-border)] p-3">
				<summary class="cursor-pointer text-sm font-semibold text-[var(--color-tron-text-primary)]">Add A Meeting</summary>
				<div class="mt-2 space-y-2">
					<input class={input} placeholder="Meeting Title" aria-label="Meeting Title" maxlength="160" bind:value={meeting.title} />
					<input class={`${input} max-w-[12rem]`} type="date" aria-label="Meeting Date" max={data.today} bind:value={meeting.date} />
					<textarea class={input} rows="8" placeholder="Transcript" aria-label="Transcript" bind:value={meeting.transcript}></textarea>
					<div class="flex flex-wrap items-center gap-2">
						<button type="button" class={btn} disabled={busy === 'meeting' || !meeting.title.trim() || !meeting.transcript.trim()} onclick={addMeeting}>
							{busy === 'meeting' ? 'Adding…' : 'Add Meeting'}
						</button>
						{#if meetingWords}<span class={`text-sm ${muted}`}>{meetingWords} words</span>{/if}
					</div>
				</div>
			</details>
		{/if}

		<div class="flex flex-wrap gap-2">
			{#each FILTERS as f (f.id)}
				<button
					type="button"
					class="rounded-full border px-3 py-1 text-xs font-medium"
					style={filter === f.id
						? 'border-color: var(--color-tron-cyan); color: var(--color-tron-cyan);'
						: 'border-color: var(--color-tron-border); color: var(--color-tron-text-secondary);'}
					aria-pressed={filter === f.id}
					onclick={() => (filter = f.id)}>{f.label} {count(f.id)}</button
				>
			{/each}
		</div>

		{#if data.memos.length === 0}
			<p class={`rounded-lg border border-[var(--color-tron-border)] p-6 text-center text-sm ${muted}`}>
				No voice notes yet. Title a note like <code>JQ spike order tips</code>.
			</p>
		{:else if shown.length === 0}
			<p class={`rounded-lg border border-[var(--color-tron-border)] p-6 text-center text-sm ${muted}`}>No notes match.</p>
		{/if}

		<ul class="space-y-3">
			{#each shown as m (m.id)}
				<li class="space-y-2 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-3">
					<div class="flex flex-wrap items-center gap-2 text-sm">
						<span class="rounded-full border px-2 py-0.5 text-xs font-semibold" style={`border-color: ${KIND_COLOR[m.kind]}; color: ${KIND_COLOR[m.kind]};`}>
							{KIND_LABEL[m.kind] ?? m.kind}
						</span>
						<span class="font-medium text-[var(--color-tron-text-primary)]">
							{#if m.needsPerson}<span style="color: var(--color-tron-orange, #f59e0b);">Needs A Person</span>{:else}{m.speaker}{/if}
						</span>
						<span class={muted}>{when(m.recordedAt)}</span>
						<span class={muted}>{m.wordCount} words · {mins(m.minutes, m.minutesEstimated)} min</span>
						{#if m.deleted}<span class={muted}>Deleted In Voicenotes</span>{/if}
					</div>
					<button type="button" class="block w-full text-left" onclick={() => toggle(m)} aria-expanded={openId === m.id}>
						<div class="font-medium text-[var(--color-tron-text-primary)]">{m.title ?? 'Untitled'}</div>
						{#if openId !== m.id}<div class={`text-sm ${muted}`}>{m.transcriptPreview}</div>{/if}
					</button>
					{#if openId === m.id}
						<div class="whitespace-pre-wrap text-sm text-[var(--color-tron-text-primary)]">{detail[m.id]?.transcript ?? m.transcriptPreview}</div>
						{#if detail[m.id]?.revisions?.length}
							<details class={`text-xs ${muted}`}>
								<summary>Revisions {detail[m.id].revisions.length}</summary>
								{#each detail[m.id].revisions as r, i (i)}
									<div class="mt-1 whitespace-pre-wrap border-t border-[var(--color-tron-border)] pt-1">{r.title ?? ''} · {when(r.replacedAt)}
{r.transcript ?? ''}</div>
								{/each}
							</details>
						{/if}
					{/if}

					<div class="text-sm" style={m.effects.status === 'failed' ? 'color: var(--color-tron-red);' : 'color: var(--color-tron-text-secondary);'} role="status">
						{effectLine(m)}
						{#if m.staleAfterEffects}· Edited after it was processed{/if}
					</div>
					{#if m.kind === 'meeting'}
						<a class="text-sm underline decoration-dotted" style="color: var(--color-tron-cyan);" href="/list/voice/meeting/{m.id}">Open Meeting</a>
					{/if}
					{#if m.ambiguousInitials}
						<div class="text-sm" style="color: var(--color-tron-orange, #f59e0b);" role="status">Initials {m.ambiguousInitials} match two people</div>
					{/if}

					{#if m.createdTaskIds.length}
						<ul class="space-y-1 text-sm">
							{#each m.createdTaskIds as id (id)}
								{@const it = data.items[id]}
								{#if it}
									<li>
										<a class="underline decoration-dotted" style="color: var(--color-tron-cyan);" href={it.href}>
											{it.trackingNumber ? `${it.trackingNumber} ` : ''}{it.title}
										</a>
										<span class={muted}> · {it.assignee ?? 'holding'} · {it.listStatus.replace('_', ' ')}</span>
									</li>
								{/if}
							{/each}
						</ul>
					{/if}

					{#each m.effects.pending as p (p.index)}
						<div
							class="flex flex-wrap items-center gap-2 rounded border border-[var(--color-tron-border)] p-2 text-sm"
							style={p.stale ? 'opacity: 0.55;' : ''}
						>
							<span class="text-[var(--color-tron-text-primary)]">{p.title}</span>
							<span class={muted}>{p.ownerUsername ?? ''}{p.change ? ` ${p.change}` : ''}{p.stale ? ' · Stale' : ''}</span>
							{#if mayDecide(m, p)}
								<button type="button" class={btn} disabled={busy === `op:${m.id}:${p.index}`} onclick={() => decide(m, p, 'confirm')}>Confirm</button>
								<button type="button" class={btn} disabled={busy === `op:${m.id}:${p.index}`} onclick={() => decide(m, p, 'reject')}>Reject</button>
							{:else}
								<span class={muted}>{p.state}{p.decidedBy ? ` by ${p.decidedBy}` : ''}</span>
							{/if}
							{#if p.problems.length}<span style="color: var(--color-tron-red);">{p.problems.join(' ')}</span>{/if}
						</div>
					{/each}
					{#each m.effects.unresolved as u, i (i)}
						<div class={`text-sm ${muted}`}>{u}</div>
					{/each}

					{#if data.canWrite}
						<div class="flex flex-wrap items-center gap-2">
							{#if m.effects.status === 'failed'}
								<button type="button" class={btn} disabled={busy === `rerun:${m.id}`} onclick={() => doRerun(m)}>Retry</button>
							{:else if m.staleAfterEffects}
								<button type="button" class={btn} disabled={busy === `rerun:${m.id}`} onclick={() => doRerun(m)}>Re-Run</button>
							{/if}
							<details class="text-sm" open={m.kind === 'unsorted' || m.needsPerson}>
								<summary class={`cursor-pointer ${muted}`}>Re-File</summary>
								<div class="mt-2 flex flex-wrap items-center gap-2">
									<select class={`${input} w-auto`} aria-label="Kind" value={refileOf(m).kind} onchange={(e) => setRefile(m, { kind: e.currentTarget.value })}>
										<option value="spike">Spike</option>
										<option value="meeting">Meeting</option>
										<option value="eod">EOD</option>
										<option value="unsorted">Unsorted</option>
									</select>
									<select class={`${input} w-auto`} aria-label="Person" value={refileOf(m).speakerId} onchange={(e) => setRefile(m, { speakerId: e.currentTarget.value })}>
										<option value="">Person</option>
										{#each data.people as p (p.id)}
											<option value={p.id}>{p.name}</option>
										{/each}
									</select>
									<button type="button" class={btn} disabled={busy === `refile:${m.id}`} onclick={() => doRefile(m)}>
										{busy === `refile:${m.id}` ? 'Saving…' : 'Re-File'}
									</button>
								</div>
							</details>
						</div>
					{/if}
				</li>
			{/each}
		</ul>
	{:else}
		<div class="flex items-center justify-between gap-2">
			<a class={btn} href={weekHref(data.prevWeek)}>Previous</a>
			<div class="text-sm font-medium text-[var(--color-tron-text-primary)]">Week Of {dayLabel(data.monday)}</div>
			<a class={btn} href={weekHref(data.nextWeek)} aria-disabled={data.isThisWeek} style={data.isThisWeek ? 'opacity: 0.4; pointer-events: none;' : ''}>Next</a>
		</div>

		{#if data.tab === 'metrics'}
			{#if rows.length === 0}
				<p class={`rounded-lg border border-[var(--color-tron-border)] p-6 text-center text-sm ${muted}`}>No notes this week.</p>
			{:else}
				<div class="overflow-x-auto rounded-lg border border-[var(--color-tron-border)]">
					<table class="w-full border-collapse">
						<thead class="bg-[var(--color-tron-bg-secondary)]">
							<tr>
								{#each COLS as c, i (c.id)}
									<th class={`${th} ${i === 0 ? 'sticky left-0 bg-[var(--color-tron-bg-secondary)]' : ''}`} aria-sort={sortBy === c.id ? (sortDir === 1 ? 'ascending' : 'descending') : 'none'}>
										<button type="button" class="uppercase" onclick={() => sort(c.id)}>{c.label}{sortBy === c.id ? (sortDir === 1 ? ' ▲' : ' ▼') : ''}</button>
									</th>
									{#if c.id === 'eodDays'}<th class={th}>S / M / E</th>{/if}
								{/each}
							</tr>
						</thead>
						<tbody>
							{#each rows as r (r.username)}
								<tr class="border-t border-[var(--color-tron-border)]">
									<td class={`${td} sticky left-0 bg-[var(--color-tron-bg-primary)] font-medium`}>
										<button type="button" class="underline decoration-dotted" onclick={() => (cell = cell === r.username ? null : r.username)}>{r.user.name}</button>
									</td>
									<td class={td}>{r.notes}</td>
									<td class={td}>{mins(r.minutes, r.minutesEstimated)}</td>
									<td class={td}>{r.words}</td>
									<td class={td}>{r.tasksCreated}</td>
									<td class={td}>{r.eodDays}/5</td>
									<td class={td}>{r.byKind.spike} / {r.byKind.meeting} / {r.byKind.eod}</td>
									<td class={td}>{r.medianWords}</td>
									<td class={td}>{r.kept}</td>
									<td class={td}>{r.short}</td>
									<td class={td}>{r.duplicates}</td>
								</tr>
								{#if cell === r.username}
									<tr class="border-t border-[var(--color-tron-border)]">
										<td class="px-3 py-2 text-sm" colspan={COLS.length + 1}>
											<ul class="space-y-1">
												{#each notesOf(r) as m (m.id)}
													<li class={muted}>
														<span style={`color: ${KIND_COLOR[m.kind]};`}>{KIND_LABEL[m.kind]}</span>
														· {when(m.recordedAt)} · {m.title ?? 'Untitled'} · {m.wordCount} words · {m.tasksCreated} tasks
													</li>
												{/each}
											</ul>
										</td>
									</tr>
								{/if}
							{/each}
						</tbody>
					</table>
				</div>
			{/if}
		{:else}
			{#if data.checkin.length === 0}
				<p class={`rounded-lg border border-[var(--color-tron-border)] p-6 text-center text-sm ${muted}`}>No end-of-day notes this week.</p>
			{:else}
				{#if data.isAdmin}<a class={btn} href="/list/voice/checkin">Edit Roster</a>{/if}
				<div class="overflow-x-auto rounded-lg border border-[var(--color-tron-border)]">
					<table class="w-full border-collapse">
						<thead class="bg-[var(--color-tron-bg-secondary)]">
							<tr>
								<th class={`${th} sticky left-0 bg-[var(--color-tron-bg-secondary)]`}>Person</th>
								{#each data.days as d (d)}<th class={th}>{dayLabel(d)}</th>{/each}
								<th class={th}>Sent</th>
							</tr>
						</thead>
						<tbody>
							{#each data.checkin as r (r.username)}
								<tr class="border-t border-[var(--color-tron-border)]">
									<td class={`${td} sticky left-0 bg-[var(--color-tron-bg-primary)] font-medium`}>{r.name}</td>
									{#each r.cells as n, i (i)}
										<td class={td} style={n ? 'color: var(--color-tron-cyan);' : ''}>{n ? (n > 1 ? `X ${n}` : 'X') : data.days[i] <= data.today ? '·' : ''}</td>
									{/each}
									<td class={td}>{r.sent}/5</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
			{/if}
		{/if}
	{/if}
</div>

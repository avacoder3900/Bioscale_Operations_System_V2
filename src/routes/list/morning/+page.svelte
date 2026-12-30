<script lang="ts">
	// Morning review (hub PRD 18 §6): the nightly draft for one day. A manager accepts, edits or rejects each
	// proposal; Apply Accepted is the only thing here that changes a list.
	import { goto, invalidateAll } from '$app/navigation';
	import { listApi, btn, btnPrimary, chip, field } from '$lib/components/list/list-client';

	type Payload = { title?: string; description?: string; doneWhen?: string; waitingOn?: string; order?: string[]; missing?: string; username?: string | null };
	type Proposal = {
		id: string; type: string; taskId: string | null; username: string | null; payload: Payload; reason: string; sources: string[];
		decision: 'pending' | 'accepted' | 'rejected'; editedPayload: Payload | null; appliedAt: string | null; applyError: string | null;
	};
	type Person = { username: string; did: string[]; doing: string[]; blocked: string[]; reported: boolean };
	type Synthesis = {
		id: string; day: string; status: 'draft' | 'reviewed'; mode: 'ai' | 'fallback'; llmError: string | null; inputCut: boolean; dropped: number;
		summary: { headline: string; byPerson: Person[]; decisions: { text: string; by: string | null; source: string | null }[]; risks: string[] };
		proposals: Proposal[]; sourceLines: { id: string; label: string; text: string }[]; reviewedBy: string | null; reviewedAt: string | null;
	};
	type Task = { id: string; number: string | null; title: string; description: string | null; doneWhen: string | null; owner: string | null; status: string };
	type Context = { tasks: Record<string, Task>; people: string[]; lists: Record<string, { id: string; number: string | null; title: string }[]> };

	let { data } = $props();
	const s = $derived(data.synthesis as Synthesis | null);
	const ctx = $derived((data.context ?? { tasks: {}, people: [], lists: {} }) as Context);
	const days = $derived(data.days as { day: string; status: string }[]);
	const isDraft = $derived(s?.status === 'draft');

	let busy = $state('');
	let error = $state('');
	let result = $state('');
	let editing = $state<string | null>(null);
	let form = $state<Payload>({});

	const TYPE_LABEL: Record<string, string> = {
		mark_done: 'Mark Done', follow_up: 'Follow Up', add_task: 'Add Task', assign: 'Assign', move_to_holding: 'Move To Holding',
		set_waiting: 'Set Waiting', reorder: 'Reorder', needs_detail: 'Needs Detail'
	};
	const EDITABLE: Record<string, (keyof Payload)[]> = {
		mark_done: [], follow_up: ['title', 'description'], add_task: ['title', 'description', 'doneWhen', 'username'], assign: ['username'],
		move_to_holding: [], set_waiting: ['waitingOn'], reorder: ['order'], needs_detail: ['title', 'description']
	};
	const HOLDING = 'Holding';

	const fmtDay = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
	const eff = (p: Proposal): Payload => ({ ...p.payload, ...(p.editedPayload ?? {}), username: p.editedPayload?.username !== undefined ? p.editedPayload.username : p.username });
	const taskLabel = (id: string | null | undefined) => {
		const t = id ? ctx.tasks[id] : null;
		return t ? `${t.number ? `${t.number} ` : ''}${t.title}` : (id ?? '');
	};
	const personOf = (p: Proposal) => eff(p).username ?? (p.taskId ? ctx.tasks[p.taskId]?.owner : null) ?? HOLDING;
	const groups = $derived.by(() => {
		const map = new Map<string, Proposal[]>();
		for (const p of s?.proposals ?? []) map.set(personOf(p), [...(map.get(personOf(p)) ?? []), p]);
		return [...map.entries()].sort((a, b) => (a[0] === HOLDING ? 1 : b[0] === HOLDING ? -1 : a[0].localeCompare(b[0])));
	});
	const quotes = (p: Proposal) => p.sources.map((id) => s?.sourceLines.find((l) => l.id === id)).filter((l): l is { id: string; label: string; text: string } => !!l);
	const accepted = $derived((s?.proposals ?? []).filter((p) => p.decision === 'accepted').length);

	async function decide(p: Proposal, body: { decision?: string; editedPayload?: Payload | null }) {
		if (!s || busy) return false;
		busy = p.id;
		error = '';
		const res = await listApi(`/api/list/morning/${s.id}/proposals/${p.id}`, 'POST', body);
		busy = '';
		if (!res.ok) {
			error = res.error;
			return false;
		}
		await invalidateAll();
		return true;
	}

	function openEdit(p: Proposal) {
		const e = eff(p);
		const task = p.taskId ? ctx.tasks[p.taskId] : null;
		form = {
			title: e.title ?? (p.type === 'needs_detail' ? (task?.title ?? '') : ''),
			description: e.description ?? (p.type === 'needs_detail' ? (task?.description ?? '') : ''),
			doneWhen: e.doneWhen ?? '',
			waitingOn: e.waitingOn ?? '',
			username: e.username ?? '',
			order: [...(e.order ?? [])]
		};
		editing = p.id;
	}
	async function saveEdit(p: Proposal) {
		const edited: Payload = {};
		for (const k of EDITABLE[p.type] ?? []) (edited as Record<string, unknown>)[k] = form[k];
		if (await decide(p, { editedPayload: edited })) editing = null;
	}
	function move(i: number, by: number) {
		const o = [...(form.order ?? [])];
		const j = i + by;
		if (j < 0 || j >= o.length) return;
		[o[i], o[j]] = [o[j], o[i]];
		form.order = o;
	}

	async function finish(kind: 'apply' | 'skip') {
		if (!s || busy) return;
		busy = kind;
		error = '';
		result = '';
		const res = await listApi<{ applied?: number; failed?: number }>(`/api/list/morning/${s.id}/${kind}`, 'POST', {});
		busy = '';
		if (!res.ok) {
			error = res.error;
			return;
		}
		if (kind === 'apply') result = `${res.data.applied ?? 0} applied${res.data.failed ? `, ${res.data.failed} failed` : ''}.`;
		await goto(`/list/morning?day=${s.day}`, { invalidateAll: true });
	}
</script>

<header class="flex flex-wrap items-center justify-between gap-2">
	<h2 class="tron-text-primary text-2xl font-bold">Morning Review</h2>
	{#if days.length}
		<select
			aria-label="Day"
			value={s?.day ?? ''}
			onchange={(e) => goto(`/list/morning?day=${e.currentTarget.value}`)}
			class="min-h-11 rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-tertiary)] px-2 text-sm tron-text-primary"
		>
			{#each days as d (d.day)}
				<option value={d.day}>{fmtDay(d.day)} · {d.status === 'draft' ? 'Draft' : 'Reviewed'}</option>
			{/each}
		</select>
	{/if}
</header>

{#if !s}
	<p class="tron-text-muted py-8 text-center text-sm">No morning draft yet.</p>
{:else}
	<section class="space-y-2 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-3" data-morning-summary>
		<div class="flex flex-wrap items-center gap-1.5">
			<span class="tron-text-secondary text-sm">{fmtDay(s.day)}</span>
			{#if s.status === 'draft'}
				<span class={chip} style="background: rgba(245,158,11,0.15); color: #f59e0b;">Draft</span>
			{:else}
				<span class={chip} style="background: rgba(52,211,153,0.15); color: #34d399;">Reviewed</span>
			{/if}
			{#if s.mode === 'fallback'}<span class={chip} style="background: rgba(148,163,184,0.15); color: #94a3b8;">Plain Summary</span>{/if}
			{#if s.inputCut}<span class={chip} style="background: rgba(148,163,184,0.15); color: #94a3b8;">Input Cut</span>{/if}
			{#if s.dropped}<span class={chip} style="background: rgba(148,163,184,0.15); color: #94a3b8;">{s.dropped} Dropped</span>{/if}
		</div>
		<p class="tron-text-primary text-lg font-bold">{s.summary.headline}</p>
		{#if s.llmError}<p class="tron-text-muted text-sm">{s.llmError}</p>{/if}
		{#if s.status === 'reviewed' && s.reviewedBy}<p class="tron-text-muted text-sm">Reviewed by {s.reviewedBy}</p>{/if}
	</section>

	{#each s.summary.byPerson as p (p.username)}
		<section class="space-y-1 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-3" data-morning-person={p.username}>
			<div class="flex flex-wrap items-center gap-1.5">
				<h3 class="tron-text-primary text-base font-bold">{p.username}</h3>
				{#if !p.reported}<span class={chip} style="background: rgba(248,113,113,0.15); color: #f87171;">No Note</span>{/if}
			</div>
			{#each [['Did', p.did], ['Doing', p.doing], ['Blocked', p.blocked]] as [name, rows] (name)}
				{#if (rows as string[]).length}
					<div>
						<h4 class="tron-text-secondary text-xs font-semibold uppercase tracking-wide">{name}</h4>
						<ul class="tron-text-primary list-disc pl-5 text-sm">
							{#each rows as string[] as line, i (i)}<li>{line}</li>{/each}
						</ul>
					</div>
				{/if}
			{/each}
		</section>
	{/each}

	{#if s.summary.decisions.length}
		<section class="space-y-1 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-3">
			<h3 class="tron-text-primary text-base font-bold">Decisions</h3>
			<ul class="tron-text-primary list-disc pl-5 text-sm">
				{#each s.summary.decisions as d, i (i)}<li>{d.text}{d.by ? ` (${d.by})` : ''}</li>{/each}
			</ul>
		</section>
	{/if}
	{#if s.summary.risks.length}
		<section class="space-y-1 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-3">
			<h3 class="tron-text-primary text-base font-bold">Risks</h3>
			<ul class="tron-text-primary list-disc pl-5 text-sm">
				{#each s.summary.risks as r, i (i)}<li>{r}</li>{/each}
			</ul>
		</section>
	{/if}

	<header class="flex flex-wrap items-baseline justify-between gap-2 pt-2">
		<h3 class="tron-text-primary text-xl font-bold">Proposals</h3>
		<p class="tron-text-secondary text-sm">{accepted} Accepted · {s.proposals.length} Total</p>
	</header>
	{#if !s.proposals.length}
		<p class="tron-text-muted py-4 text-center text-sm">No proposals.</p>
	{/if}

	{#each groups as [person, list] (person)}
		<section class="space-y-2" data-morning-group={person}>
			<h4 class="tron-text-secondary text-sm font-semibold">{person}</h4>
			{#each list as p (p.id)}
				{@const e = eff(p)}
				<article class="space-y-2 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-3" data-proposal={p.id}>
					<div class="flex flex-wrap items-center gap-1.5">
						<span class={chip} style="background: rgba(34,211,238,0.15); color: var(--color-tron-cyan);">{TYPE_LABEL[p.type] ?? p.type}</span>
						{#if p.appliedAt}
							<span class={chip} style="background: rgba(52,211,153,0.15); color: #34d399;">Applied</span>
						{:else if p.applyError}
							<span class={chip} style="background: rgba(248,113,113,0.15); color: #f87171;">Failed</span>
						{:else if p.decision === 'accepted'}
							<span class={chip} style="background: rgba(52,211,153,0.15); color: #34d399;">Accepted</span>
						{:else if p.decision === 'rejected'}
							<span class={chip} style="background: rgba(148,163,184,0.15); color: #94a3b8;">Rejected</span>
						{/if}
						{#if p.editedPayload}<span class={chip} style="background: rgba(245,158,11,0.15); color: #f59e0b;">Edited</span>{/if}
					</div>

					{#if p.taskId}
						<a href="/list/item/{p.taskId}" class="tron-text-primary block break-words text-base font-bold hover:text-[var(--color-tron-cyan)]">{taskLabel(p.taskId)}</a>
					{/if}
					{#if e.title && (p.type === 'add_task' || p.type === 'follow_up' || p.editedPayload?.title)}
						<p class="tron-text-primary break-words text-base {p.taskId ? '' : 'font-bold'}">{p.taskId ? 'Next: ' : ''}{e.title}</p>
					{/if}
					{#if e.description && (p.type === 'add_task' || p.type === 'follow_up' || p.editedPayload?.description)}<p class="tron-text-secondary whitespace-pre-line text-sm">{e.description}</p>{/if}
					{#if e.doneWhen}<p class="tron-text-secondary text-sm">Done When: {e.doneWhen}</p>{/if}
					{#if p.type === 'assign' || p.type === 'add_task'}<p class="tron-text-secondary text-sm">Owner: {e.username ?? HOLDING}</p>{/if}
					{#if e.waitingOn}<p class="tron-text-secondary text-sm">Waiting On: {e.waitingOn}</p>{/if}
					{#if e.missing}<p class="tron-text-secondary text-sm">Missing: {e.missing}</p>{/if}
					{#if p.type === 'reorder' && e.order?.length}
						<ol class="tron-text-primary list-decimal pl-5 text-sm">
							{#each e.order as id (id)}<li>{taskLabel(id)}</li>{/each}
						</ol>
					{/if}

					{#if p.reason}<p class="tron-text-primary text-sm">{p.reason}</p>{/if}
					{#each quotes(p) as q (q.id)}
						<blockquote class="tron-text-secondary border-l-2 border-[var(--color-tron-border)] pl-2 text-sm">
							<span class="tron-text-muted block text-xs">{q.label}</span>
							{q.text}
						</blockquote>
					{/each}
					{#if p.applyError}<p class="text-sm" style="color: #f87171;" role="alert">{p.applyError}</p>{/if}

					{#if editing === p.id}
						<div class="space-y-2 border-t border-[var(--color-tron-border)] pt-2">
							{#each EDITABLE[p.type] ?? [] as k (k)}
								{#if k === 'title'}
									<label class="block text-sm"><span class="tron-text-secondary">Short Line</span><input class={field} bind:value={form.title} maxlength="120" /></label>
								{:else if k === 'description'}
									<label class="block text-sm"><span class="tron-text-secondary">Description</span><textarea class={field} rows="3" bind:value={form.description} maxlength="1000"></textarea></label>
								{:else if k === 'doneWhen'}
									<label class="block text-sm"><span class="tron-text-secondary">Done When</span><input class={field} bind:value={form.doneWhen} maxlength="300" /></label>
								{:else if k === 'waitingOn'}
									<label class="block text-sm"><span class="tron-text-secondary">Waiting On</span><input class={field} bind:value={form.waitingOn} maxlength="120" /></label>
								{:else if k === 'username'}
									<label class="block text-sm">
										<span class="tron-text-secondary">Owner</span>
										<select class={field} bind:value={form.username}>
											{#if p.type === 'add_task'}<option value="">{HOLDING}</option>{/if}
											{#each ctx.people as u (u)}<option value={u}>{u}</option>{/each}
										</select>
									</label>
								{:else if k === 'order'}
									<div class="space-y-1">
										<span class="tron-text-secondary text-sm">Order</span>
										{#each form.order ?? [] as id, i (id)}
											<div class="flex items-center gap-1">
												<span class="tron-text-primary min-w-0 flex-1 break-words text-sm">{i + 1}. {taskLabel(id)}</span>
												<button type="button" class={btn} onclick={() => move(i, -1)} disabled={i === 0}>Up</button>
												<button type="button" class={btn} onclick={() => move(i, 1)} disabled={i === (form.order?.length ?? 0) - 1}>Down</button>
												<button type="button" class={btn} onclick={() => (form.order = (form.order ?? []).filter((x) => x !== id))}>Remove</button>
											</div>
										{/each}
										{#each (ctx.lists[e.username ?? ''] ?? []).filter((t) => !(form.order ?? []).includes(t.id)).slice(0, 12) as t (t.id)}
											<button type="button" class="{btn} w-full justify-start text-left" onclick={() => (form.order = [...(form.order ?? []), t.id])}>Add {t.number ? `${t.number} ` : ''}{t.title}</button>
										{/each}
									</div>
								{/if}
							{/each}
							<div class="flex flex-wrap gap-2">
								<button type="button" class={btnPrimary} onclick={() => saveEdit(p)} disabled={busy === p.id}>Save Edit</button>
								<button type="button" class={btn} onclick={() => (editing = null)}>Cancel</button>
								{#if p.editedPayload}<button type="button" class={btn} onclick={async () => (await decide(p, { editedPayload: null })) && (editing = null)}>Clear Edit</button>{/if}
							</div>
						</div>
					{:else if isDraft && !p.appliedAt}
						<div class="flex flex-wrap gap-2">
							<button type="button" class={p.decision === 'accepted' ? btnPrimary : btn} onclick={() => decide(p, { decision: p.decision === 'accepted' ? 'pending' : 'accepted' })} disabled={busy === p.id} aria-pressed={p.decision === 'accepted'}>Accept</button>
							{#if (EDITABLE[p.type] ?? []).length}<button type="button" class={btn} onclick={() => openEdit(p)}>Edit</button>{/if}
							<button type="button" class={btn} onclick={() => decide(p, { decision: p.decision === 'rejected' ? 'pending' : 'rejected' })} disabled={busy === p.id} aria-pressed={p.decision === 'rejected'}>Reject</button>
						</div>
					{/if}
				</article>
			{/each}
		</section>
	{/each}

	{#if error}<p class="text-sm" style="color: #f87171;" role="alert">{error}</p>{/if}
	{#if result}<p class="tron-text-secondary text-sm" role="status">{result}</p>{/if}
	{#if isDraft}
		<div class="flex flex-wrap gap-2 pb-6">
			<button type="button" class={btnPrimary} onclick={() => finish('apply')} disabled={!!busy}>{busy === 'apply' ? 'Applying…' : 'Apply Accepted'}</button>
			<button type="button" class={btn} onclick={() => finish('skip')} disabled={!!busy}>Skip This Day</button>
		</div>
	{/if}
{/if}

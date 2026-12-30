<script lang="ts">
	// Morning review (hub PRD 18 §6, PRD 25 §5, PRD 30): the night's draft, laid out to be read aloud from. The reviewer says or
	// types what they think; what was understood is shown back; Apply is the only thing here that changes a list.
	// One component for the desktop page (/list/morning) and the phone app's screen (/app/review, `app`): the same review.
	import { goto, invalidateAll } from '$app/navigation';
	import { listApi, btn, btnPrimary, chip, field } from '$lib/components/list/list-client';

	type Payload = {
		title?: string; description?: string; doneWhen?: string; waitingOn?: string; order?: string[]; missing?: string; username?: string | null;
		estimateDays?: number; parts?: { title: string; description?: string; doneWhen?: string }[]; otherTaskId?: string; outcome?: string; output?: string; taskIds?: string[]; fromPlan?: boolean; queued?: boolean; front?: boolean;
	};
	type Proposal = {
		id: string; type: string; taskId: string | null; username: string | null; goalId: string | null; link: string | null; payload: Payload; reason: string; sources: string[];
		decision: 'pending' | 'accepted' | 'rejected'; editedPayload: Payload | null; appliedAt: string | null; applyError: string | null;
	};
	type Person = { username: string; did: string[]; doing: string[]; blocked: string[]; reported: boolean };
	type GoalDay = { goalId: string; number: string | null; title: string; moved: string[]; next: string[]; blocked: string[] };
	type Goal = { id: string; number: string | null; title: string; horizon: string; owner: string | null };
	type Synthesis = {
		id: string; day: string; status: 'draft' | 'reviewed'; mode: 'ai' | 'fallback'; llmError: string | null; inputCut: boolean; dropped: number; notified?: { username: string; count: number }[];
		summary: { headline: string; byPerson: Person[]; byGoal?: GoalDay[]; decisions: { text: string; by: string | null; source: string | null }[]; risks: string[] };
		proposals: Proposal[]; sourceLines: { id: string; label: string; text: string }[]; reviewedBy: string | null; reviewedAt: string | null;
	};
	type Task = { id: string; number: string | null; title: string; description: string | null; doneWhen: string | null; owner: string | null; status: string; estimateDays?: number | null };
	type Context = { accuracy?: Record<string, { ratio: number; count: number }>; tasks: Record<string, Task>; people: string[]; lists: Record<string, { id: string; number: string | null; title: string }[]>; goals?: Record<string, Goal>; loads?: Record<string, { now: number; cap: number }> };

	let { data, app = false }: { data: any; app?: boolean } = $props();
	const here = $derived(app ? '/app/review' : '/list/morning');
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
		set_waiting: 'Set Waiting', reorder: 'Reorder', needs_detail: 'Needs Detail', attach_to_goal: 'Attach To Goal', pull_to_now: 'Pull To Now',
		hold_back: 'Hold Back', size: 'Size', split: 'Split', pair: 'Pair', goal_check: 'Goal Check', suggest_goal: 'Suggest Goal'
	};
	const OUTCOME_LABEL: Record<string, string> = { met: 'Output Looks Met', more_tasks: 'More Tasks Needed', new_plan: 'Plan Needs A New Version' };
	const EDITABLE: Record<string, (keyof Payload)[]> = {
		mark_done: [], follow_up: ['title', 'description'], add_task: ['title', 'description', 'doneWhen', 'username'], assign: ['username'],
		move_to_holding: [], set_waiting: ['waitingOn'], reorder: ['order'], needs_detail: ['title', 'description'],
		pull_to_now: ['username'], size: ['estimateDays'], suggest_goal: ['title', 'output']
	};
	const HOLDING = 'Holding';
	const GOAL_LEVEL = ['goal_check', 'suggest_goal'];
	const dayCount = (n: number) => `${n} ${n === 1 ? 'day' : 'days'}`;

	const fmtDay = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
	const eff = (p: Proposal): Payload => ({ ...p.payload, ...(p.editedPayload ?? {}), username: p.editedPayload?.username !== undefined ? p.editedPayload.username : p.username });
	const taskLabel = (id: string | null | undefined) => {
		const t = id ? ctx.tasks[id] : null;
		return t ? `${t.number ? `${t.number} ` : ''}${t.title}` : (id ?? '');
	};
	const goalLabel = (id: string | null | undefined) => {
		const g = id ? ctx.goals?.[id] : null;
		return g ? `${g.number ? `${g.number} ` : ''}${g.title}` : '';
	};
	const planPulls = $derived((s?.proposals ?? []).filter((p) => p.type === 'pull_to_now' && p.payload.fromPlan && !p.editedPayload && p.decision === 'pending' && !p.appliedAt).length);
	const byGoal = $derived(s?.summary.byGoal ?? []);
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
			order: [...(e.order ?? [])],
			estimateDays: e.estimateDays,
			output: e.output ?? ''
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

	async function acceptPulls() {
		if (!s || busy) return;
		busy = 'pulls';
		error = '';
		const res = await listApi(`/api/list/morning/${s.id}/accept-pulls`, 'POST', {});
		busy = '';
		if (!res.ok) {
			error = res.error;
			return;
		}
		await invalidateAll();
	}


	// Hub PRD 30.
	type Instruction = { id: string; type: string; said: string; words?: string; overCap?: boolean; appliedAt?: string | null; applyError?: string | null; result?: string | null };
	type PersonAfter = { username: string; firstName: string; now: number; cap: number; after: number; room: number; over: boolean; held: boolean; adds: { taskId: string | null; label: string; from: string }[] };
	type Dictation = { id: string; text: string; source: string; read: boolean; error: string | null; dropped: number };
	type Review = {
		people: PersonAfter[]; unassigned: { goalId: string; goal: string; tasks: { id: string; number: string | null; title: string }[] }[];
		understood: (Instruction & { words: string })[]; unclear: Instruction[]; removed: (Instruction & { words: string })[]; dictations: Dictation[]; unreadNotes: number; firstNames: Record<string, string>;
	};
	const review = $derived((data.review ?? { people: [], unassigned: [], understood: [], unclear: [], removed: [], dictations: [], unreadNotes: 0, firstNames: {} }) as Review);
	const nameOf = (username: string | null | undefined) => (username ? (review.firstNames[username] ?? username) : '');

	// R1: where each proposal is read. Goal questions first, then each person's block, then the rest.
	const PERSONAL = ['pull_to_now', 'hold_back', 'assign', 'reorder', 'pair'];
	const personOf = (p: Proposal) => eff(p).username ?? null;
	const isPersonal = (p: Proposal) => !!personOf(p) && (PERSONAL.includes(p.type) || p.type === 'add_task');
	const decisions = $derived((s?.proposals ?? []).filter((p) => GOAL_LEVEL.includes(p.type)));
	const changes = $derived((s?.proposals ?? []).filter((p) => !GOAL_LEVEL.includes(p.type) && !isPersonal(p)));
	const forPerson = (username: string) => (s?.proposals ?? []).filter((p) => !GOAL_LEVEL.includes(p.type) && isPersonal(p) && personOf(p) === username);
	// Everyone the draft or the review touches, and everyone with room; a person with a full list and nothing proposed is left out.
	const people = $derived(review.people.filter((p) => p.room > 0 || p.adds.length || p.held || forPerson(p.username).length));
	const unread = $derived(review.dictations.filter((d) => !d.read));

	let said = $state('');
	let box = $state<HTMLTextAreaElement | null>(null);

	async function understand(body: { text?: string; useNotes?: boolean }) {
		if (!s || busy) return;
		busy = 'understand';
		error = '';
		const res = await listApi(`/api/list/morning/${s.id}/understand`, 'POST', body);
		busy = '';
		if (!res.ok) {
			error = res.error;
			return;
		}
		if (body.text !== undefined) said = '';
		await invalidateAll();
	}
	async function remove(i: Instruction, again = false) {
		if (!s || busy) return;
		busy = i.id;
		error = '';
		const res = await listApi(`/api/list/morning/${s.id}/instructions/${i.id}`, 'DELETE');
		busy = '';
		if (!res.ok) {
			error = res.error;
			return;
		}
		await invalidateAll();
		if (again) box?.focus();
	}

	async function finish(kind: 'apply' | 'skip') {
		if (!s || busy) return;
		busy = kind;
		error = '';
		result = '';
		const res = await listApi<{ applied?: number; failed?: number; instructions?: { applied: number; failed: number } }>(`/api/list/morning/${s.id}/${kind}`, 'POST', {});
		busy = '';
		if (!res.ok) {
			error = res.error;
			return;
		}
		if (kind === 'apply') {
			const done = (res.data.applied ?? 0) + (res.data.instructions?.applied ?? 0);
			const bad = (res.data.failed ?? 0) + (res.data.instructions?.failed ?? 0);
			result = `${done} applied${bad ? `, ${bad} failed` : ''}.`;
		}
		await goto(`${here}?day=${s.day}`, { invalidateAll: true });
	}
</script>

{#snippet proposalCard(p: Proposal)}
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
			{#if p.type === 'pull_to_now' && p.payload.fromPlan && !p.editedPayload}<span class={chip} style="background: rgba(148,163,184,0.15); color: #94a3b8;">From Plan</span>{/if}
			{#if p.type === 'add_task' && p.goalId && e.front}<span class={chip} style="background: rgba(148,163,184,0.15); color: #94a3b8;">Next For Goal</span>{/if}
		</div>

		{#if p.goalId && goalLabel(p.goalId)}
			<a href="/list/goals/{p.goalId}" class="tron-text-secondary block break-words text-sm hover:text-[var(--color-tron-cyan)] {p.taskId ? '' : 'tron-text-primary text-base font-bold'}">{goalLabel(p.goalId)}</a>
		{/if}

		{#if p.taskId}
			<a href="/list/item/{p.taskId}" class="tron-text-primary block break-words text-base font-bold hover:text-[var(--color-tron-cyan)]">{taskLabel(p.taskId)}</a>
		{/if}
		{#if p.type === 'suggest_goal'}
			<p class="tron-text-primary break-words text-base font-bold">{e.title}</p>
			{#if e.output}<p class="tron-text-secondary text-sm">Output: {e.output}</p>{/if}
			{#if e.taskIds?.length}
				<ul class="tron-text-primary list-disc pl-5 text-sm">
					{#each e.taskIds as id (id)}<li>{taskLabel(id)}</li>{/each}
				</ul>
			{/if}
		{:else if e.title && (p.type === 'add_task' || p.type === 'follow_up' || p.editedPayload?.title)}
			<p class="tron-text-primary break-words text-base {p.taskId ? '' : 'font-bold'}">{p.taskId ? 'Next: ' : ''}{e.title}</p>
		{/if}
		{#if e.description && (p.type === 'add_task' || p.type === 'follow_up' || p.editedPayload?.description)}<p class="tron-text-secondary whitespace-pre-line text-sm">{e.description}</p>{/if}
		{#if e.doneWhen}<p class="tron-text-secondary text-sm">Done When: {e.doneWhen}</p>{/if}
		{#if p.type === 'assign' || p.type === 'add_task'}<p class="tron-text-secondary text-sm">{e.queued ? 'Planned For' : 'Owner'}: {e.username ?? HOLDING}</p>{/if}
		{#if p.type === 'pull_to_now'}<p class="tron-text-secondary text-sm">To: {e.username}</p>{/if}
		{#if e.estimateDays}
			{@const was = p.taskId ? ctx.tasks[p.taskId]?.estimateDays : null}
			{@const usual = p.taskId ? ctx.accuracy?.[ctx.tasks[p.taskId]?.owner ?? ''] : null}
			<p class="tron-text-secondary flex flex-wrap items-center gap-1.5 text-sm" data-size-line>
				<span>Estimate: {was ? `${dayCount(was)} → ` : ''}{dayCount(e.estimateDays)}</span>
				{#if usual}<span class={chip} style="background: rgba(148,163,184,0.15); color: #94a3b8;">Usually {usual.ratio.toFixed(1)}x</span>{/if}
			</p>
		{/if}
		{#if p.type === 'split' && e.parts?.length}
			<ol class="tron-text-primary list-decimal pl-5 text-sm">
				{#each e.parts as part, i (i)}<li>{part.title}{part.doneWhen ? ` (Done When: ${part.doneWhen})` : ''}</li>{/each}
			</ol>
		{/if}
		{#if p.type === 'pair' && e.otherTaskId}
			<a href="/list/item/{e.otherTaskId}" class="tron-text-primary block break-words text-sm hover:text-[var(--color-tron-cyan)]">With: {taskLabel(e.otherTaskId)}</a>
		{/if}
		{#if p.type === 'goal_check' && e.outcome}<p class="tron-text-secondary text-sm">{OUTCOME_LABEL[e.outcome] ?? e.outcome}</p>{/if}
		{#if p.link && p.decision === 'accepted'}
			<a href={p.link} class="{btn} inline-flex" data-proposal-link>{p.type === 'goal_check' ? 'Check Goal' : 'New Goal'}</a>
		{/if}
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
					{:else if k === 'estimateDays'}
						<label class="block text-sm"><span class="tron-text-secondary">Estimate (days)</span><input class={field} type="number" min="0.25" max="10" step="0.25" bind:value={form.estimateDays} /></label>
					{:else if k === 'output'}
						<label class="block text-sm"><span class="tron-text-secondary">Output</span><textarea class={field} rows="2" bind:value={form.output} maxlength="600"></textarea></label>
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
{/snippet}

{#snippet sayBox()}
	<section class="space-y-2 rounded-lg border border-[var(--color-tron-cyan)] bg-[var(--color-tron-bg-secondary)] p-3 {app ? 'say-pinned' : ''}" data-say>
		<h3 class="tron-text-primary text-base font-bold"><label for="say-box">Say What You Think</label></h3>
		<textarea id="say-box" bind:this={box} bind:value={said} class="{field} text-base" rows={app ? 2 : 4} maxlength="8000" placeholder="Say What You Think" autocapitalize="sentences" enterkeyhint="enter"></textarea>
		<div class="flex flex-wrap gap-2">
			<button type="button" class="{btnPrimary} min-h-11" onclick={() => understand({ text: said })} disabled={!!busy || !said.trim()} data-read>{busy === 'understand' ? 'Reading…' : 'Read It Back'}</button>
			{#if review.unreadNotes}
				<button type="button" class="{btn} min-h-11" onclick={() => understand({ useNotes: true })} disabled={!!busy} data-use-note>Use My Latest Review Note</button>
			{/if}
		</div>
	</section>
{/snippet}

<div class="review-root space-y-3 {app ? 'pb-2' : 'pb-6'}">
<header class="flex flex-wrap items-center justify-between gap-2">
	{#if !app}<h2 class="tron-text-primary text-2xl font-bold">Morning Review</h2>{/if}
	{#if days.length}
		<select
			aria-label="Day"
			value={s?.day ?? ''}
			onchange={(e) => goto(`${here}?day=${e.currentTarget.value}`)}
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
		{#if s.llmError}<p class="tron-text-muted text-sm">{s.llmError}</p>{/if}
		{#if s.status === 'reviewed' && s.reviewedBy}<p class="tron-text-muted text-sm">Reviewed by {s.reviewedBy}</p>{/if}
	</section>


	{#if decisions.length}
		<h3 class="tron-text-primary pt-2 text-xl font-bold">Needs A Decision</h3>
		<section class="space-y-2" data-morning-group="Goals">
			{#each decisions as p (p.id)}{@render proposalCard(p)}{/each}
		</section>
	{/if}

	<header class="flex flex-wrap items-baseline justify-between gap-2 pt-2">
		<h3 class="tron-text-primary text-xl font-bold">By Person</h3>
		{#if isDraft && planPulls}<button type="button" class="{btn} min-h-11" onclick={acceptPulls} disabled={!!busy} data-accept-pulls>Accept All Pulls</button>{/if}
	</header>
	{#each people as person (person.username)}
		<section class="space-y-2 rounded-lg border border-[var(--color-tron-border)] p-3" data-morning-group={person.username}>
			<div class="flex flex-wrap items-center gap-1.5">
				<h4 class="tron-text-primary text-lg font-bold">{person.firstName}</h4>
				<span class={chip} style={person.over ? 'background: rgba(248,113,113,0.15); color: #f87171;' : 'background: rgba(148,163,184,0.15); color: #94a3b8;'} data-morning-load={person.username}>{person.after} Of {person.cap}</span>
				{#if person.after !== person.now}<span class={chip} style="background: rgba(148,163,184,0.15); color: #94a3b8;">Now {person.now}</span>{/if}
				{#if person.room > 0}<span class={chip} style="background: rgba(52,211,153,0.15); color: #34d399;">Room {person.room}</span>{/if}
				{#if person.over}<span class={chip} style="background: rgba(248,113,113,0.15); color: #f87171;">Over Cap</span>{/if}
				{#if person.held}<span class={chip} style="background: rgba(245,158,11,0.15); color: #f59e0b;">Held Today</span>{/if}
			</div>
			{#if person.adds.length}
				<ul class="tron-text-primary list-disc pl-5 text-sm" data-after-apply>
					{#each person.adds as a, i (i)}<li class="break-words">{a.label}</li>{/each}
				</ul>
			{/if}
			{#each forPerson(person.username) as p (p.id)}{@render proposalCard(p)}{/each}
		</section>
	{/each}
	{#if !people.length}<p class="tron-text-muted py-2 text-sm">Nobody Has Room.</p>{/if}

	{#if review.unassigned.length}
		<h3 class="tron-text-primary pt-2 text-xl font-bold">Needs A Person</h3>
		{#each review.unassigned as g (g.goalId)}
			<section class="space-y-1 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-3" data-needs-person={g.goalId}>
				<a href="/list/goals/{g.goalId}" class="tron-text-secondary block break-words text-sm font-semibold hover:text-[var(--color-tron-cyan)]">{g.goal}</a>
				<ul class="tron-text-primary space-y-1 text-base">
					{#each g.tasks as t (t.id)}
						<li class="break-words"><a href="/list/item/{t.id}" class="hover:text-[var(--color-tron-cyan)]"><span class="font-bold">{t.number ?? ''}</span> {t.title}</a></li>
					{/each}
				</ul>
			</section>
		{/each}
	{/if}

	{#if changes.length}
		<h3 class="tron-text-primary pt-2 text-xl font-bold">Changes</h3>
		<section class="space-y-2" data-morning-group="Changes">
			{#each changes as p (p.id)}{@render proposalCard(p)}{/each}
		</section>
	{/if}
	{#if !s.proposals.length}<p class="tron-text-muted py-2 text-sm">No Proposals.</p>{/if}

	{#if isDraft && !app}{@render sayBox()}{/if}

	{#if review.understood.length || review.unclear.length || unread.length}
		<h3 class="tron-text-primary pt-2 text-xl font-bold">What I Understood</h3>
		<section class="space-y-2" data-understood>
			{#each review.understood as i (i.id)}
				<article class="space-y-1 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-3" data-instruction={i.id}>
					<div class="flex flex-wrap items-start justify-between gap-2">
						<p class="tron-text-primary min-w-0 flex-1 break-words text-base font-bold">{i.words}</p>
						{#if isDraft && !i.appliedAt}<button type="button" class="{btn} min-h-11" onclick={() => remove(i)} disabled={!!busy}>Remove</button>{/if}
					</div>
					<div class="flex flex-wrap items-center gap-1.5">
						{#if i.appliedAt}<span class={chip} style="background: rgba(52,211,153,0.15); color: #34d399;">Applied</span>{/if}
						{#if i.applyError && !i.appliedAt}<span class={chip} style="background: rgba(248,113,113,0.15); color: #f87171;">Failed</span>{/if}
						{#if i.overCap}<span class={chip} style="background: rgba(248,113,113,0.15); color: #f87171;">Over Cap</span>{/if}
						{#if i.result}<span class="tron-text-secondary text-sm">{i.result}</span>{/if}
					</div>
					{#if i.said}<blockquote class="tron-text-secondary border-l-2 border-[var(--color-tron-border)] pl-2 text-sm">{i.said}</blockquote>{/if}
					{#if i.applyError && !i.appliedAt}<p class="text-sm" style="color: #f87171;" role="alert">{i.applyError}</p>{/if}
				</article>
			{/each}
			{#each review.unclear as i (i.id)}
				<article class="space-y-1 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-3" data-unclear={i.id}>
					<div class="flex flex-wrap items-start justify-between gap-2">
						<div class="min-w-0 flex-1">
							<span class={chip} style="background: rgba(245,158,11,0.15); color: #f59e0b;">Unclear</span>
							<blockquote class="tron-text-primary mt-1 break-words border-l-2 border-[var(--color-tron-border)] pl-2 text-sm">{i.said}</blockquote>
						</div>
						{#if isDraft}<button type="button" class="{btn} min-h-11" onclick={() => remove(i, true)} disabled={!!busy}>Say It Again</button>{/if}
					</div>
				</article>
			{/each}
			{#each unread as d (d.id)}
				<article class="space-y-1 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-3" data-unread={d.id}>
					<p class="text-sm font-semibold" style="color: #f59e0b;" role="status">{d.error ?? 'Could Not Read This; Use The Buttons'}</p>
					<blockquote class="tron-text-secondary whitespace-pre-line break-words border-l-2 border-[var(--color-tron-border)] pl-2 text-sm">{d.text}</blockquote>
				</article>
			{/each}
		</section>
	{/if}

	{#if error}<p class="text-sm" style="color: #f87171;" role="alert">{error}</p>{/if}
	{#if result}<p class="tron-text-secondary text-sm" role="status">{result}</p>{/if}
	{#if s.status === 'reviewed' && s.notified?.length}
		<div class="flex flex-wrap items-center gap-1.5" data-told>
			{#each s.notified as n (n.username)}
				<span class={chip} style="background: rgba(52,211,153,0.15); color: #34d399;">{nameOf(n.username)}: {n.count} New {n.count === 1 ? 'Task' : 'Tasks'}</span>
			{/each}
		</div>
	{/if}
	{#if isDraft}
		<div class="flex flex-wrap items-center gap-2">
			<button type="button" class="{btnPrimary} min-h-11" onclick={() => finish('apply')} disabled={!!busy} data-apply>{busy === 'apply' ? 'Applying…' : 'Apply'}</button>
			<button type="button" class="{btn} min-h-11" onclick={() => finish('skip')} disabled={!!busy}>Skip This Day</button>
			<p class="tron-text-secondary text-sm">{accepted} Accepted · {review.understood.filter((i) => !i.appliedAt).length} Understood</p>
		</div>
	{/if}

	<h3 class="tron-text-primary pt-2 text-xl font-bold">Yesterday</h3>
	<section class="space-y-1 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-3" data-morning-headline>
		<p class="tron-text-primary text-lg font-bold">{s.summary.headline}</p>
	</section>
	{#if byGoal.length}
		<h4 class="tron-text-secondary text-sm font-semibold">By Goal</h4>
		{#each byGoal as g (g.goalId)}
			<section class="space-y-1 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-3" data-morning-goal={g.goalId}>
				<a href="/list/goals/{g.goalId}" class="tron-text-primary block break-words text-base font-bold hover:text-[var(--color-tron-cyan)]">{g.number ? `${g.number} ` : ''}{g.title}</a>
				{#each [['Moved', g.moved], ['Next', g.next], ['Blocked', g.blocked]] as [name, rows] (name)}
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
	{/if}

	{#each s.summary.byPerson as p (p.username)}
		<section class="space-y-1 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-3" data-morning-person={p.username}>
			<div class="flex flex-wrap items-center gap-1.5">
				<h4 class="tron-text-primary text-base font-bold">{p.username}</h4>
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
			<h4 class="tron-text-primary text-base font-bold">Decisions</h4>
			<ul class="tron-text-primary list-disc pl-5 text-sm">
				{#each s.summary.decisions as d, i (i)}<li>{d.text}{d.by ? ` (${d.by})` : ''}</li>{/each}
			</ul>
		</section>
	{/if}
	{#if s.summary.risks.length}
		<section class="space-y-1 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-3">
			<h4 class="tron-text-primary text-base font-bold">Risks</h4>
			<ul class="tron-text-primary list-disc pl-5 text-sm">
				{#each s.summary.risks as r, i (i)}<li>{r}</li>{/each}
			</ul>
		</section>
	{/if}


	{#if isDraft && app}{@render sayBox()}{/if}
{/if}
</div>

<style>
	/* Hub PRD 30 R15: on the phone the box stays in reach, above the tab bar (and above the keyboard when it is open). */
	.review-root :global(.say-pinned) {
		position: sticky;
		bottom: calc(env(safe-area-inset-bottom) + 4rem);
		z-index: 10;
		box-shadow: 0 -6px 16px rgba(0, 0, 0, 0.45);
	}
</style>

<script lang="ts">
	// One goal (hub PRD 24 §4): its output, plan, tasks in order, the check when its tasks run out, and its history.
	// Writes go through /api/list/goals and /api/list/items.
	import { invalidateAll } from '$app/navigation';
	import { LIST_STATUS_META, type ListStatus } from '$lib/shared/list-status';
	import { GOAL_NOTE_MAX, HORIZON_LABEL, type GoalCheckOutcome, type GoalTask, type GoalView } from '$lib/shared/goals';
	import ListBanner from '$lib/components/list/ListBanner.svelte';
	import GoalForm from '$lib/components/list/GoalForm.svelte';
	import { btn, btnPrimary, chip, createItem, field, personName, saveItemExtras, titleProblem, type Person } from '$lib/components/list/list-client';
	import {
		attachTasks,
		checkGoal,
		closeGoal,
		detachTask,
		movedIds,
		nameOf,
		needsPerson,
		NEEDS_PERSON_STYLE,
		patchGoal,
		reorderGoalTasks,
		setItemGoalFields,
		setPlannedForMany,
		type GoalFormProblem,
		type GoalFormValues,
		type QueuePosition,
		type TaskLabel
	} from '$lib/components/list/goals-client';

	type PlanRef = { id: string; title: string; version: string | null };
	type EarlierPlan = PlanRef & { from: string | null; to: string | null };
	type Loose = TaskLabel & { id: string };

	let { data } = $props();
	const goal = $derived(data.goal as GoalView);
	const tasks = $derived(data.tasks as GoalTask[]);
	const people = $derived(data.people as Person[]);
	const isManager = $derived(data.isManager as boolean);
	const open = $derived(goal.status === 'open');
	/** Management, or the goal's owner: order the queue, plan who gets what, add and remove tasks (PRD 22 R11). */
	const canEdit = $derived((data.canEdit as boolean) && open);
	const manage = $derived(isManager && open);
	const earlier = $derived((data.earlierPlans as EarlierPlan[]) ?? []);
	const plans = $derived(((data.plans as PlanRef[]) ?? []).filter((p) => p.id !== goal.plan?.id));
	const loose = $derived((data.loose as Loose[]) ?? []);
	/** PRD 22 R20: earlier outputs of a goal that has been in Now, with who changed them and why. */
	type OutputChange = { output: string; previous: string; changedAt: string | null; changedBy: string; reason: string };
	const outputChanges = $derived((data.outputHistory as OutputChange[]) ?? []);

	const isOpen = (s: string) => s === 'on_list' || s === 'doing' || s === 'waiting';
	const onLists = $derived(tasks.filter((t) => isOpen(t.listStatus)));
	const queued = $derived(tasks.filter((t) => t.listStatus === 'holding'));
	const done = $derived(tasks.filter((t) => !isOpen(t.listStatus) && t.listStatus !== 'holding'));
	const queuedIds = $derived(queued.map((t) => t.id));
	/** PRD 23 R21, R24: queued, nobody named, and the owner does not do the work. */
	const unassigned = $derived(queued.filter((t) => needsPerson(t, goal)));
	/** What an empty Planned For means under this goal. */
	const nobody = $derived(goal.ownerDoesWork ? 'Goal Owner' : 'No One');
	/** Queued tasks ticked for "Set Planned For" (PRD 23 R24). */
	let picked = $state<string[]>([]);
	let pickedFor = $state('');
	const pickedIds = $derived(picked.filter((id) => queuedIds.includes(id)));
	const pick = (id: string, on: boolean) => (picked = on ? [...new Set([...picked, id])] : picked.filter((x) => x !== id));

	let error = $state<string | null>(null);
	let busy = $state(false);
	type Panel = null | 'edit' | 'add' | 'attach' | 'check' | 'close';
	// Opened from the morning review (?check=1&outcome=…): the check panel with that choice made.
	// svelte-ignore state_referenced_locally
	const asked = (data.check as { outcome: GoalCheckOutcome | null } | null) ?? null;
	// svelte-ignore state_referenced_locally
	let panel = $state<Panel>(asked ? 'check' : null);
	let add = $state({ title: '', description: '', doneWhen: '', plannedFor: '' });
	let search = $state('');
	/** "Put First" (PRD 22 R21): the task goes to the front of the goal's queue. */
	let addFirst = $state(false);
	let attachFirst = $state(false);
	const pos = (first: boolean): QueuePosition => (first ? 'front' : 'end');
	let checkChoice = $state<GoalCheckOutcome | null>(asked?.outcome ?? null);
	let checkNote = $state('');
	/** After "New Plan": where to draft it and how to attach it. */
	let planNext = $state(false);
	let usePlan = $state('');
	let closeNote = $state('');
	/** The close was refused because tasks are still on lists (TASKS_OPEN): list them and offer Close Anyway. */
	let closeBlocked = $state(false);

	const card = 'space-y-2 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-3';
	const heading = 'tron-text-secondary text-sm font-bold uppercase tracking-wide';
	const sub = 'tron-text-muted flex items-baseline gap-2 text-xs font-bold uppercase tracking-wide';
	const label = 'tron-text-muted block text-xs';
	const statusStyle = (s: string) => {
		const m = LIST_STATUS_META[s as ListStatus];
		return m ? `background: ${m.color}22; color: ${m.color};` : '';
	};
	const statusLabel = (s: string) => LIST_STATUS_META[s as ListStatus]?.label ?? s;
	const when = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');
	const CHECK_LABEL: Record<GoalCheckOutcome, string> = { met: 'Output Is There', more_tasks: 'More Tasks', new_plan: 'New Plan' };
	const found = $derived.by(() => {
		const q = search.trim().toLowerCase();
		if (!q) return [];
		return loose.filter((t) => (t.trackingNumber ?? '').toLowerCase().includes(q) || t.title.toLowerCase().includes(q)).slice(0, 12);
	});
	type HistoryRow = { key: string; at: string | null; title: string; text: string | null; by: string | null; href: string | null };
	const history = $derived.by(() => {
		const rows: HistoryRow[] = goal.checks.map((c, i) => ({ key: `check:${i}`, at: c.at, title: CHECK_LABEL[c.outcome] ?? c.outcome, text: c.note, by: c.by, href: null }));
		for (const [i, o] of outputChanges.entries()) rows.push({ key: `output:${i}`, at: o.changedAt, title: 'Output Changed', text: [o.reason, o.previous ? `Was: ${o.previous}` : null].filter(Boolean).join('\n'), by: o.changedBy || null, href: null });
		for (const p of earlier) rows.push({ key: `plan:${p.id}:${p.to}`, at: p.to, title: 'Plan Replaced', text: `${p.title}${p.version ? ` ${p.version}` : ''}`, by: null, href: `/list/plans/${encodeURIComponent(p.id)}` });
		if (goal.closedAt) rows.push({ key: 'closed', at: goal.closedAt, title: goal.status === 'dropped' ? 'Dropped' : 'Closed', text: goal.closeNote, by: null, href: null });
		rows.push({ key: 'created', at: goal.createdAt, title: 'Created', text: null, by: null, href: null });
		return rows.sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''));
	});

	function show(p: Panel) {
		if (p === 'add') add = { title: '', description: '', doneWhen: '', plannedFor: '' };
		if (p === 'attach') search = '';
		if (p === 'check') {
			checkChoice = null;
			checkNote = '';
		}
		if (p === 'close') {
			closeNote = '';
			closeBlocked = false;
		}
		panel = panel === p ? null : p;
	}
	/** Run one write; a refusal goes to the banner. The page reloads either way. */
	async function run<T>(call: () => Promise<{ ok: true; data: T } | { ok: false; error: string }>): Promise<T | null> {
		if (busy) return null;
		busy = true;
		const res = await call();
		busy = false;
		if (!res.ok) error = res.error;
		await invalidateAll();
		return res.ok ? res.data : null;
	}
	async function saveEdit(v: GoalFormValues): Promise<GoalFormProblem> {
		const res = await patchGoal(goal.id, {
			title: v.title,
			...(v.output !== (goal.output ?? '') ? { output: v.output, ...(v.reason ? { outputReason: v.reason } : {}) } : {}),
			...(v.ownerId && v.ownerId !== goal.owner?._id ? { ownerId: v.ownerId } : {}),
			...(v.horizon !== goal.horizon ? { horizon: v.horizon } : {})
		});
		if (!res.ok) return { error: res.error, code: res.code };
		panel = null;
		await invalidateAll();
		return null;
	}
	const move = (id: string, dir: -1 | 1) => {
		const ids = movedIds(queuedIds, id, dir);
		if (ids) run(() => reorderGoalTasks(goal.id, ids));
	};
	async function planPicked() {
		if (!pickedIds.length || busy) return;
		const ids = pickedIds;
		const ok = await run(() => setPlannedForMany(goal.id, ids, pickedFor || null));
		if (ok) picked = [];
	}
	const planFor = (t: GoalTask, e: Event) => run(() => setItemGoalFields(t.id, { plannedFor: (e.currentTarget as HTMLSelectElement).value || null }));

	async function addTask(e: SubmitEvent) {
		e.preventDefault();
		const title = add.title.trim();
		if (busy || titleProblem(title)) return;
		busy = true;
		// A queued task: made in holding under the goal, with who it is planned for; then its done-when.
		const made = await createItem({
			title,
			assigneeId: null,
			goalId: goal.id,
			...(addFirst ? { position: 'front' } : {}),
			...(add.description.trim() ? { description: add.description.trim() } : {}),
			...(add.plannedFor ? { plannedFor: add.plannedFor } : {})
		});
		let problem = made.ok ? null : made.error;
		if (made.ok && add.doneWhen.trim()) {
			const r = await saveItemExtras(made.data.item.id, { finalOutput: add.doneWhen.trim() });
			if (!r.ok) problem = r.error;
		}
		busy = false;
		if (problem) error = problem;
		else add = { title: '', description: '', doneWhen: '', plannedFor: add.plannedFor };
		await invalidateAll();
	}

	async function sendCheck(e: SubmitEvent) {
		e.preventDefault();
		if (!checkChoice || busy) return;
		const note = checkNote.trim();
		if (checkChoice === 'met') {
			busy = true;
			const res = await closeGoal(goal.id, { outcome: 'met', note });
			busy = false;
			if (!res.ok) error = res.error;
			else panel = null;
			await invalidateAll();
			return;
		}
		const outcome = checkChoice;
		const ok = await run(() => checkGoal(goal.id, { outcome, note }));
		if (!ok) return;
		if (outcome === 'more_tasks') {
			panel = null;
			show('add');
		} else {
			panel = null;
			planNext = true;
		}
	}
	async function attachPlan(e: SubmitEvent) {
		e.preventDefault();
		if (!usePlan) return;
		const ok = await run(() => patchGoal(goal.id, { planId: usePlan }));
		if (ok) {
			usePlan = '';
			planNext = false;
		}
	}
	async function drop(force: boolean) {
		if (busy) return;
		busy = true;
		const res = await closeGoal(goal.id, { outcome: 'dropped', note: closeNote.trim(), ...(force ? { force: true } : {}) });
		busy = false;
		if (res.ok) panel = null;
		else if (!force && onLists.length) closeBlocked = true;
		if (!res.ok) error = res.error;
		await invalidateAll();
	}
</script>

<ListBanner bind:message={error} />

<p class="text-sm"><a class="tron-text-secondary underline hover:text-[var(--color-tron-cyan)]" href="/list/goals">Goals</a></p>

<section class={card} data-goal-id={goal.id}>
	<div class="flex flex-wrap items-start justify-between gap-2">
		<div class="min-w-0 flex-1 basis-56">
			{#if goal.number}<p class="tron-text-muted font-mono text-xs" data-goal-number>{goal.number}</p>{/if}
			<h2 class="tron-text-primary break-words text-xl font-bold leading-snug">{goal.title}</h2>
		</div>
		<div class="flex flex-wrap gap-2">
			{#if manage}
				<button type="button" class={btn} onclick={() => show('edit')}>{panel === 'edit' ? 'Cancel' : 'Edit'}</button>
				<button type="button" class={goal.needsCheck ? btnPrimary : btn} aria-expanded={panel === 'check'} onclick={() => show('check')} data-action="check-goal">Check Goal</button>
			{/if}
		</div>
	</div>
	<p class="tron-text-secondary flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
		<span data-goal-owner>{goal.owner ? nameOf(goal.owner, people) : 'No Owner'}</span>
		<span class="{chip} tron-text-secondary bg-[var(--color-tron-bg-tertiary)]" data-goal-horizon={goal.horizon}>{HORIZON_LABEL[goal.horizon]}</span>
		{#if goal.cycle > 1}<span class="{chip} tron-text-secondary bg-[var(--color-tron-bg-tertiary)]">Cycle {goal.cycle}</span>{/if}
		{#if !open}<span class={chip} style="background: rgba(148, 163, 184, 0.2); color: #94a3b8;" data-goal-status={goal.status}>{goal.status === 'dropped' ? 'Dropped' : 'Closed'} {when(goal.closedAt)}</span>{/if}
		{#if goal.needsCheck}<span class={chip} style="background: rgba(245, 158, 11, 0.2); color: #f59e0b;" data-chip="needs-check">Needs Check</span>{/if}
		{#if unassigned.length}<span class={chip} style={NEEDS_PERSON_STYLE} data-chip="needs-person">Needs A Person {unassigned.length}</span>{/if}
		{#if goal.flagged}<span class={chip} style="background: color-mix(in srgb, var(--color-tron-red) 20%, transparent); color: var(--color-tron-red);">Flagged</span>{/if}
	</p>
	{#if manage}
		<label class="tron-text-secondary flex min-h-11 w-fit items-center gap-2 text-sm">
			<input type="checkbox" class="h-5 w-5" checked={!!goal.ownerDoesWork} disabled={busy} onchange={(e) => { const on = e.currentTarget.checked; run(() => patchGoal(goal.id, { ownerDoesWork: on })); }} data-owner-does-work />
			Owner Does The Tasks
		</label>
	{:else if goal.ownerDoesWork}
		<p class="tron-text-muted text-xs" data-owner-does-work>Owner Does The Tasks</p>
	{/if}
	{#if !open && goal.closeNote}<p class="tron-text-secondary whitespace-pre-wrap break-words text-sm">{goal.closeNote}</p>{/if}
	{#if manage && panel === 'edit'}
		<div class="border-t border-[var(--color-tron-border)] pt-2">
			<GoalForm {people} initial={{ title: goal.title, output: goal.output ?? '', ownerId: goal.owner?._id ?? '', horizon: goal.horizon }} reasonForOutput={goal.horizon === 'now' || outputChanges.length > 0} onsubmit={saveEdit} oncancel={() => (panel = null)} />
		</div>
	{/if}
</section>

{#if manage && (panel === 'check' || (goal.needsCheck && panel === null && !planNext))}
	<section class="{card} border-[#f59e0b]" data-panel="check">
		<h3 class={heading}>Check Goal</h3>
		<div class="flex flex-wrap gap-2">
			{#each ['met', 'more_tasks', 'new_plan'] as const as c (c)}
				<button type="button" class="{btn} {checkChoice === c ? 'border-[var(--color-tron-cyan)] text-[var(--color-tron-cyan)]' : ''}" aria-pressed={checkChoice === c} onclick={() => (checkChoice = c)} data-check={c}>{CHECK_LABEL[c]}</button>
			{/each}
		</div>
		{#if checkChoice}
			<form class="space-y-2" onsubmit={sendCheck}>
				<label class={label}>Note
					<textarea class="{field} py-2" rows="2" maxlength={GOAL_NOTE_MAX} bind:value={checkNote} data-check-note></textarea>
				</label>
				<div class="flex flex-wrap gap-2">
					<button type="submit" class={btnPrimary} disabled={busy} data-check-save>{checkChoice === 'met' ? 'Close Goal As Met' : `Record ${CHECK_LABEL[checkChoice]}`}</button>
					<button type="button" class={btn} onclick={() => { checkChoice = null; if (panel === 'check') panel = null; }}>Cancel</button>
				</div>
			</form>
		{/if}
	</section>
{/if}

<section class={card} data-section="output">
	<h3 class={heading}>Output</h3>
	{#if goal.output}
		<p class="tron-text-primary whitespace-pre-wrap break-words text-sm">{goal.output}</p>
	{:else}
		<p class="tron-text-muted text-sm">No output written yet.</p>
	{/if}
</section>

<section class={card} data-section="plan">
	<h3 class={heading}>Plan</h3>
	{#if goal.plan}
		<p class="break-words text-sm">
			<a class="text-[var(--color-tron-cyan)] hover:underline" href="/list/plans/{encodeURIComponent(goal.plan.id)}" data-goal-plan>{goal.plan.title}</a>
			{#if goal.plan.version}<span class="tron-text-muted text-xs"> {goal.plan.version}</span>{/if}
		</p>
	{:else}
		<p class="tron-text-muted text-sm">No plan attached.</p>
	{/if}
	{#if manage}
		{#if planNext}<p class="text-sm"><a class="text-[var(--color-tron-cyan)] underline" href="/list/plans" data-draft-plan>Draft The Next Plan</a></p>{/if}
		{#if plans.length}
			<form class="flex flex-wrap gap-2" onsubmit={attachPlan} data-use-plan>
				<select class="{field} min-w-0 flex-1 basis-48" aria-label="Plan" bind:value={usePlan}>
					<option value="" disabled>Plan</option>
					{#each plans as p (p.id)}
						<option value={p.id}>{p.title}{p.version ? ` ${p.version}` : ''}</option>
					{/each}
				</select>
				<button type="submit" class={btn} disabled={!usePlan || busy}>Use This Plan</button>
			</form>
		{/if}
	{/if}
	{#if earlier.length}
		<h4 class={sub}>Earlier Plans</h4>
		<ul class="space-y-1" data-earlier-plans>
			{#each earlier as p (`${p.id}:${p.to}`)}
				<li class="break-words text-sm">
					<a class="tron-text-secondary hover:underline" href="/list/plans/{encodeURIComponent(p.id)}">{p.title}</a>
					<span class="tron-text-muted text-xs">{p.version ?? ''} {when(p.from)}{p.to ? ` To ${when(p.to)}` : ''}</span>
				</li>
			{/each}
		</ul>
	{/if}
</section>

{#snippet taskLine(t: GoalTask)}
	<a class="tron-text-primary min-w-0 flex-1 break-words text-sm hover:text-[var(--color-tron-cyan)]" href="/list/item/{encodeURIComponent(t.id)}">
		{#if t.trackingNumber}<span class="tron-text-muted mr-1 font-mono text-xs">{t.trackingNumber}</span>{/if}{t.title}
	</a>
{/snippet}

<section class={card} data-section="tasks">
	<div class="flex flex-wrap items-center justify-between gap-2">
		<h3 class={heading}>Tasks <span class="tron-text-muted text-xs font-medium">{tasks.length}</span></h3>
		{#if canEdit}
			<div class="flex flex-wrap gap-2">
				<button type="button" class={btn} aria-expanded={panel === 'add'} onclick={() => show('add')} data-action="add-task">Add Task</button>
				<button type="button" class={btn} aria-expanded={panel === 'attach'} onclick={() => show('attach')} data-action="attach-existing">Attach Existing</button>
			</div>
		{/if}
	</div>

	{#if canEdit && panel === 'add'}
		<form class="space-y-2 border-t border-[var(--color-tron-border)] pt-2" onsubmit={addTask} data-panel="add-task">
			<label class={label}>Short Line
				<input class={field} type="text" maxlength="200" autocomplete="off" bind:value={add.title} required data-field="title" />
			</label>
			<label class={label}>Description
				<textarea class="{field} py-2" rows="2" maxlength="4000" bind:value={add.description} data-field="description"></textarea>
			</label>
			<label class={label}>Done When
				<textarea class="{field} py-2" rows="2" maxlength="2000" bind:value={add.doneWhen} data-field="doneWhen"></textarea>
			</label>
			<label class={label}>Planned For
				<select class={field} bind:value={add.plannedFor} data-field="plannedFor">
					<option value="">{nobody}</option>
					{#each people as p (p._id)}
						<option value={p._id}>{personName(p)}</option>
					{/each}
				</select>
			</label>
			<div class="flex flex-wrap items-center gap-2">
				<button type="submit" class={btnPrimary} disabled={busy || !add.title.trim()}>Add Task</button>
				<label class="tron-text-secondary flex min-h-11 items-center gap-2 text-sm">
					<input type="checkbox" class="h-5 w-5" bind:checked={addFirst} data-put-first="add" />
					Put First
				</label>
				<button type="button" class={btn} onclick={() => (panel = null)}>Close</button>
			</div>
		</form>
	{:else if canEdit && panel === 'attach'}
		<div class="space-y-2 border-t border-[var(--color-tron-border)] pt-2" data-panel="attach-existing">
			<div class="flex flex-wrap items-center gap-2">
				<input class="{field} min-w-0 flex-1 basis-48" type="search" placeholder="Number Or Text" aria-label="Number Or Text" autocomplete="off" bind:value={search} />
				<label class="tron-text-secondary flex min-h-11 items-center gap-2 text-sm">
					<input type="checkbox" class="h-5 w-5" bind:checked={attachFirst} data-put-first="attach" />
					Put First
				</label>
			</div>
			{#if search.trim() && !found.length}<p class="tron-text-muted text-sm">No loose task matches.</p>{/if}
			<ul class="divide-y divide-[var(--color-tron-border)]">
				{#each found as t (t.id)}
					<li class="flex items-center gap-2 py-1.5">
						<span class="tron-text-secondary min-w-0 flex-1 break-words text-sm">
							{#if t.trackingNumber}<span class="tron-text-muted mr-1 font-mono text-xs">{t.trackingNumber}</span>{/if}{t.title}
						</span>
						<button type="button" class="{btn} shrink-0" disabled={busy} onclick={() => run(() => attachTasks(goal.id, [t.id], pos(attachFirst)))}>Attach</button>
					</li>
				{/each}
			</ul>
		</div>
	{/if}

	{#if !tasks.length}<p class="tron-text-muted text-sm">No tasks under this goal yet.</p>{/if}

	{#if onLists.length}
		<h4 class={sub}>On Lists <span class="font-medium">{onLists.length}</span></h4>
		<ul class="divide-y divide-[var(--color-tron-border)]" data-tasks="on-lists">
			{#each onLists as t (t.id)}
				<li class="flex flex-wrap items-center gap-x-2 gap-y-1 py-1.5" data-task-id={t.id}>
					<span class="{chip} w-16 shrink-0 justify-center" style={statusStyle(t.listStatus)}>{statusLabel(t.listStatus)}</span>
					{@render taskLine(t)}
					<span class="tron-text-secondary shrink-0 text-xs">{t.assignee ? nameOf(t.assignee, people) : ''}</span>
					{#if canEdit}<button type="button" class="{btn} min-h-9 shrink-0 px-2 text-xs" disabled={busy} onclick={() => run(() => detachTask(goal.id, t.id))}>Remove From Goal</button>{/if}
				</li>
			{/each}
		</ul>
	{/if}

	{#if queued.length}
		<h4 class={sub}>
			Queued <span class="font-medium">{queued.length}</span>
			{#if unassigned.length}<span class="{chip} normal-case tracking-normal" style={NEEDS_PERSON_STYLE} data-needs-person-count>Needs A Person {unassigned.length}</span>{/if}
		</h4>
		{#if canEdit}
			<div class="flex flex-wrap items-center gap-2" data-plan-many>
				{#if unassigned.length}
					<button type="button" class="{btn} min-h-9 px-2 text-xs" disabled={busy} onclick={() => (picked = unassigned.map((t) => t.id))} data-pick-unassigned>Select Needs A Person</button>
				{/if}
				{#if pickedIds.length}
					<select class="{field} min-h-9 w-auto min-w-0 flex-1 basis-32 text-sm" aria-label="Planned For" disabled={busy} bind:value={pickedFor} data-plan-many-person>
						<option value="">{nobody}</option>
						{#each people as p (p._id)}
							<option value={p._id}>{personName(p)}</option>
						{/each}
					</select>
					<button type="button" class="{btnPrimary} min-h-9 px-2 text-xs" disabled={busy} onclick={planPicked} data-plan-many-save>Set Planned For {pickedIds.length}</button>
					<button type="button" class="{btn} min-h-9 px-2 text-xs" disabled={busy} onclick={() => (picked = [])}>Clear</button>
				{/if}
			</div>
		{/if}
		<ol class="divide-y divide-[var(--color-tron-border)]" data-tasks="queued">
			{#each queued as t, i (t.id)}
				<li class="space-y-1.5 py-2" data-task-id={t.id}>
					<div class="flex items-start gap-2">
						{#if canEdit}
							<input type="checkbox" class="mt-0.5 h-5 w-5 shrink-0" aria-label="Select {t.trackingNumber ?? t.title}" checked={picked.includes(t.id)} onchange={(e) => pick(t.id, e.currentTarget.checked)} data-pick />
						{:else}
							<span class="tron-text-muted w-5 shrink-0 text-right text-xs leading-5">{i + 1}</span>
						{/if}
						{@render taskLine(t)}
						{#if needsPerson(t, goal)}
							<span class="{chip} shrink-0" style={NEEDS_PERSON_STYLE} data-chip="needs-person">Needs A Person</span>
						{:else if !canEdit}
							<span class="tron-text-secondary shrink-0 text-xs">{t.plannedFor ? nameOf(t.plannedFor, people) : goal.owner ? nameOf(goal.owner, people) : ''}</span>
						{/if}
					</div>
					{#if t.needs.length}<p class="tron-text-muted pl-7 text-xs" data-needs={t.needs.join(',')}>Needs Detail</p>{/if}
					{#if canEdit}
						<div class="flex flex-wrap items-center gap-2 pl-7">
							<button type="button" class="{btn} min-h-9 w-11 px-0" disabled={busy || i === 0} onclick={() => move(t.id, -1)} aria-label="Move Up">▲</button>
							<button type="button" class="{btn} min-h-9 w-11 px-0" disabled={busy || i === queued.length - 1} onclick={() => move(t.id, 1)} aria-label="Move Down">▼</button>
							<select class="{field} min-h-9 w-auto min-w-0 flex-1 basis-32 text-sm" aria-label="Planned For" disabled={busy} value={t.plannedFor?._id ?? ''} onchange={(e) => planFor(t, e)} data-planned-for>
								<option value="">{nobody}</option>
								{#each people as p (p._id)}
									<option value={p._id}>{personName(p)}</option>
								{/each}
							</select>
							<button type="button" class="{btn} min-h-9 px-2 text-xs" disabled={busy} onclick={() => run(() => detachTask(goal.id, t.id))}>Remove From Goal</button>
						</div>
					{/if}
				</li>
			{/each}
		</ol>
	{/if}

	{#if done.length}
		<h4 class={sub}>Done <span class="font-medium">{done.length}</span></h4>
		<ul class="divide-y divide-[var(--color-tron-border)]" data-tasks="done">
			{#each done as t (t.id)}
				<li class="flex flex-wrap items-center gap-x-2 gap-y-1 py-1.5 opacity-80" data-task-id={t.id}>
					{@render taskLine(t)}
					{#if t.listStatus === 'dropped'}<span class={chip} style={statusStyle('dropped')}>Dropped</span>{/if}
					<span class="tron-text-muted shrink-0 text-xs">{t.assignee ? nameOf(t.assignee, people) : ''}</span>
				</li>
			{/each}
		</ul>
	{/if}
</section>

{#if manage}
	<section class={card} data-section="close">
		<div class="flex flex-wrap items-center justify-between gap-2">
			<h3 class={heading}>Close Goal</h3>
			<button type="button" class={btn} aria-expanded={panel === 'close'} onclick={() => show('close')} data-action="close-goal">{panel === 'close' ? 'Cancel' : 'Close Goal'}</button>
		</div>
		{#if panel === 'close'}
			<form class="space-y-2" onsubmit={(e) => { e.preventDefault(); drop(false); }} data-panel="close">
				<p class="tron-text-secondary text-sm">Outcome: Dropped</p>
				<label class={label}>Note
					<textarea class="{field} py-2" rows="2" maxlength={GOAL_NOTE_MAX} bind:value={closeNote} data-close-note></textarea>
				</label>
				{#if closeBlocked}
					<div data-close-blocked>
						<p class="text-sm" style="color: #f59e0b;">Still On Lists</p>
						<ul class="list-disc pl-5">
							{#each onLists as t (t.id)}
								<li class="tron-text-secondary break-words text-sm">{t.trackingNumber ?? ''} {t.title}{t.assignee ? ` · ${nameOf(t.assignee, people)}` : ''}</li>
							{/each}
						</ul>
					</div>
				{/if}
				<div class="flex flex-wrap gap-2">
					{#if closeBlocked}
						<button type="button" class={btnPrimary} disabled={busy} onclick={() => drop(true)} data-close-anyway>Close Anyway</button>
					{:else}
						<button type="submit" class={btnPrimary} disabled={busy} data-close-save>Drop Goal</button>
					{/if}
				</div>
			</form>
		{/if}
	</section>
{/if}

<section class={card} data-section="history">
	<h3 class={heading}>History</h3>
	<ul class="divide-y divide-[var(--color-tron-border)]">
		{#each history as h (h.key)}
			<li class="py-1.5 text-sm">
				<p class="flex flex-wrap items-baseline justify-between gap-2">
					<span class="tron-text-primary font-semibold">{h.title}</span>
					<span class="tron-text-muted text-xs">{h.by ? `${h.by} · ` : ''}{when(h.at)}</span>
				</p>
				{#if h.text}
					{#if h.href}<a class="tron-text-secondary break-words hover:underline" href={h.href}>{h.text}</a>{:else}<p class="tron-text-secondary whitespace-pre-wrap break-words">{h.text}</p>{/if}
				{/if}
			</li>
		{/each}
	</ul>
</section>

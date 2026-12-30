<script lang="ts">
	// One list item, used on every list page. All actions are plain buttons (no hover-only controls).
	import { invalidateAll } from '$app/navigation';
	import { LIST_STATUS_META } from '$lib/shared/list-status';
	import SpawnButton from '$lib/components/hub/SpawnButton.svelte';
	import WorkAreaPicker from '$lib/components/hub/WorkAreaPicker.svelte';
	import Deliverables from './Deliverables.svelte';
	import { suggestWorkMode } from '$lib/shared/list-pairing';
	import type { GoalRef } from '$lib/shared/goals';
	import { goalLabel, setItemGoalFields } from './goals-client';
	import { btn, btnPrimary, chip, field, fixHref, needsChip, personName, titleProblem, type ItemChange, type ListItem, type Person } from './list-client';

	let {
		item,
		people = [],
		meId,
		canWrite = false,
		showOwner = false,
		showStatus = false,
		goals = [],
		looseTab = null,
		busy = false,
		onchange,
		onmove,
		canMoveUp = false,
		canMoveDown = false,
		showScores = false,
		isManager = false,
		allowedWorkAreas = null,
		inlineActions = false,
		onreplace,
		onerror
	}: {
		item: ListItem;
		people?: Person[];
		meId: string;
		canWrite?: boolean;
		/** Show whose item it is (team and holding views). */
		showOwner?: boolean;
		/** Show the status chip on open rows too (a list grouped by goal has no status headings). */
		showStatus?: boolean;
		/** Open goals a loose row can be attached to (Loose Work, PRD 24 R18). */
		goals?: GoalRef[];
		/** Which Loose Work tab the row is on: adds Move To Next or Later, and Keep on Flagged. */
		looseTab?: 'next' | 'later' | 'flagged' | null;
		busy?: boolean;
		onchange: (id: string, change: ItemChange) => void | Promise<void>;
		/** Present only where the list can be re-ordered. */
		onmove?: (id: string, dir: -1 | 1) => void;
		canMoveUp?: boolean;
		canMoveDown?: boolean;
		/** The list is in ranked order: show the score chip, the reason and "New" on unranked rows (PRD 13 R15, R16). */
		showScores?: boolean;
		/** The viewer holds list:manage: Pin, Unpin, give with a pin or a note. */
		isManager?: boolean;
		/** Work areas the viewer may start a session in (the picker's `allowed`). */
		allowedWorkAreas?: readonly string[] | null;
		/** Put the action buttons on the title's line, right-aligned and compact (holding). They wrap under the title on narrow screens. */
		inlineActions?: boolean;
		/** The server's item after a change made inside the row (deliverables). */
		onreplace?: (item: ListItem) => void;
		onerror?: (message: string) => void;
	} = $props();

	type Panel = null | 'more' | 'wait' | 'drop' | 'give' | 'edit' | 'reviewdone' | 'deliverables' | 'next' | 'attach';
	let attachTo = $state('');
	let working = $state(false);
	/** Goal, distance and Keep go through the item route; the page reloads to show where the row went. */
	async function setGoalFields(body: Parameters<typeof setItemGoalFields>[1]) {
		if (working) return;
		working = true;
		panel = null;
		const res = await setItemGoalFields(item.id, body);
		working = false;
		if (!res.ok) onerror?.(res.error);
		await invalidateAll();
	}
	const looseHorizon = $derived(item.horizon === 'next' ? 'next' : 'later');
	let panel = $state<Panel>(null);
	let waitingOn = $state('');
	let reason = $state('');
	// "Done, next…" (PRD 14 B): one text box; Enter saves.
	let nextTitle = $state('');
	const focusOnOpen = (el: HTMLElement) => el.focus();
	let giveTo = $state('');
	let givePin = $state(false);
	let giveNote = $state('');
	let edit = $state({ title: '', description: '', project: '', tags: '', dueDate: '', workMode: 'either', workArea: 'none', reviewerId: '', pinned: false });
	const titleError = $derived(titleProblem(edit.title));
	const deliverablesDone = $derived(item.deliverables.filter((d) => d.status === 'done').length);
	// The work mode shown is a suggestion until the person picks one (PRD 13 §8.5).
	let suggested = $state<string | null>(null);

	const status = $derived(item.listStatus);
	const open = $derived(status === 'on_list' || status === 'doing' || status === 'waiting');
	const mine = $derived(item.assignee?._id === meId);
	const days = $derived(item.daysOnList);
	const daysStyle = $derived(
		days >= 7
			? 'background: color-mix(in srgb, var(--color-tron-red) 20%, transparent); color: var(--color-tron-red);'
			: days >= 3
				? 'background: rgba(245, 158, 11, 0.2); color: #f59e0b;'
				: 'background: var(--color-tron-bg-tertiary); color: var(--color-tron-text-secondary);'
	);
	const due = $derived(item.dueDate ? new Date(item.dueDate) : null);
	const overdue = $derived(!!due && open && due.getTime() < Date.now() - 86400000);
	const fmtDay = (d: Date) => d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
	const sourceLabel = $derived(
		!item.source || item.source === 'list'
			? 'Manual'
			: item.source.startsWith('voice:')
				? `Voice ${item.source.slice(6)}`
				: item.source.replace(/[-_:]/g, ' ')
	);
	const giveChoices = $derived(people.filter((p) => p._id !== item.assignee?._id));
	const pinnedByName = $derived.by(() => {
		const p = people.find((x) => x.username === item.pinnedBy);
		return p ? personName(p) : item.pinnedBy;
	});
	const isTriage = $derived(item.source === 'system:triage');
	// Closing a review asks once whether the reviewed item is done too (R42).
	const asksAboutOriginal = $derived(
		!!item.review && !item.review.ofArchived && !!item.review.ofStatus && item.review.ofStatus !== 'done' && item.review.ofStatus !== 'dropped'
	);

	function send(change: ItemChange) {
		panel = null;
		return onchange(item.id, change);
	}
	function openPanel(p: Panel) {
		if (p === 'wait') waitingOn = item.waitingOn ?? '';
		if (p === 'drop') reason = '';
		if (p === 'next') nextTitle = '';
		if (p === 'attach') attachTo = '';
		if (p === 'give') {
			giveTo = '';
			givePin = false;
			giveNote = '';
		}
		if (p === 'edit') {
			const hint = item.workMode === 'either' ? suggestWorkMode({ workArea: item.workArea, routine: item.routine, tags: item.tags }) : 'either';
			suggested = hint === 'either' ? null : hint;
			edit = {
				title: item.title,
				description: item.description ?? '',
				project: item.project ?? '',
				tags: item.tags.join(', '),
				dueDate: item.dueDate ? item.dueDate.slice(0, 10) : '',
				workMode: suggested ?? item.workMode,
				workArea: item.workArea,
				reviewerId: item.reviewerId ?? '',
				pinned: item.managerPinned
			};
		}
		panel = panel === p ? null : p;
	}
	function saveEdit(e: SubmitEvent) {
		e.preventDefault();
		if (titleError) return;
		send({
			patch: {
				title: edit.title,
				description: edit.description,
				project: edit.project,
				tags: edit.tags.split(',').map((t) => t.trim()).filter(Boolean),
				dueDate: edit.dueDate || null,
				workMode: edit.workMode,
				workArea: edit.workArea,
				reviewerId: edit.reviewerId || null,
				...(isManager && edit.pinned !== item.managerPinned ? { managerPinned: edit.pinned } : {})
			}
		});
	}
	function done() {
		if (asksAboutOriginal) openPanel('reviewdone');
		else send({ status: 'done' });
	}
	function doneNext(e: SubmitEvent) {
		e.preventDefault();
		const title = nextTitle.trim();
		if (titleProblem(title)) return;
		send({ followUp: { title } });
	}
	function give(e: SubmitEvent) {
		e.preventDefault();
		if (!giveTo) return;
		const note = giveNote.trim();
		send({ assigneeId: giveTo, ...(givePin ? { patch: { managerPinned: true } } : {}), ...(note ? { note } : {}) });
	}
	const modeLabel = (value: string, label: string) => (suggested === value && edit.workMode === value ? `${label} (Suggested)` : label);
	// In line with the title the buttons are shorter from the `sm` breakpoint up; below it they keep the full touch height.
	const small = $derived(inlineActions ? ' sm:min-h-9 sm:px-2.5' : '');
</script>

{#snippet actions()}
	{#if status === 'holding'}
		<button type="button" class="{btnPrimary}{small}" disabled={busy} onclick={() => send({ assigneeId: 'me' })}>Take</button>
		<button type="button" class="{btn}{small}" disabled={busy} onclick={() => openPanel('give')}>Give To…</button>
	{:else if status === 'done' || status === 'dropped'}
		<button type="button" class="{btn}{small}" disabled={busy} onclick={() => send({ status: 'on_list' })}>Back To On List</button>
	{:else}
		{#if status !== 'doing'}
			<button type="button" class="{btnPrimary}{small}" disabled={busy} onclick={() => send({ status: 'doing' })}>Start</button>
		{/if}
		<button type="button" class="{status === 'doing' ? btnPrimary : btn}{small}" disabled={busy} onclick={done}>Done</button>
		{#if status !== 'waiting'}
			<button type="button" class="{btn}{small}" disabled={busy} onclick={() => openPanel('wait')}>Wait</button>
		{/if}
		{#if !mine}
			<button type="button" class="{btn}{small}" disabled={busy} onclick={() => send({ assigneeId: 'me' })}>Take</button>
		{/if}
	{/if}
	<button type="button" class="{btn}{small} {inlineActions ? '' : 'ml-auto'}" disabled={busy} aria-expanded={panel === 'more'} onclick={() => openPanel('more')}>More</button>
{/snippet}

<div
	class="rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-3 {busy ? 'opacity-60' : ''}"
	style={status === 'doing' ? `border-left: 3px solid ${LIST_STATUS_META.doing.color};` : ''}
	data-item-id={item.id}
>
	<div class={inlineActions ? 'flex flex-wrap items-center gap-2 sm:flex-nowrap' : 'flex items-start gap-2'} data-row-head>
		<div class={inlineActions ? 'min-w-0 flex-1 basis-full sm:basis-0' : 'min-w-0 flex-1'}>
			<p class="tron-text-primary break-words text-base font-semibold leading-snug {status === 'done' || status === 'dropped' ? 'line-through opacity-70' : ''}">
				{item.title}
			</p>
			{#if item.summary}<p class="tron-text-muted mt-0.5 truncate text-sm" title={item.summary} data-row-summary>{item.summary}</p>{/if}
			<div class="mt-1.5 flex flex-wrap items-center gap-1.5">
				{#if item.trackingNumber}<span class="tron-text-muted text-xs">{item.trackingNumber}</span>{/if}
				{#if showOwner || status === 'done' || status === 'dropped' || (showStatus && status !== 'on_list')}
					<span class={chip} style="background: {LIST_STATUS_META[status].color}22; color: {LIST_STATUS_META[status].color};">
						{LIST_STATUS_META[status].label}
					</span>
				{/if}
				{#if showOwner && item.assignee}<span class="tron-text-secondary text-xs">{item.assignee.username}</span>{/if}
				{#if item.project}<span class="{chip} tron-text-secondary bg-[var(--color-tron-bg-tertiary)]">{item.project}</span>{/if}
				{#if days >= 1 && status !== 'done' && status !== 'dropped'}
					<span class={chip} style={daysStyle} title="Days On List">{days}d</span>
				{/if}
				{#if item.routine}
					<span class={chip} style="background: rgba(168, 85, 247, 0.2); color: #a855f7;">
						{item.routine.kind === 'pm' ? 'PM' : item.routine.kind === 'supply' ? 'Supply' : 'Cleaning'}
					</span>
				{/if}
				{#if item.workMode === 'agent'}
					<span class="{chip} border border-[var(--color-tron-cyan)] text-[var(--color-tron-cyan)]">Agent</span>
				{:else if item.workMode === 'hands_on'}
					<span class="{chip} tron-text-secondary border border-[var(--color-tron-border)]">Hands On</span>
				{/if}
				{#if item.managerPinned}
					<span class={chip} style="background: rgba(245, 158, 11, 0.2); color: #f59e0b;">{pinnedByName ? `Pinned By ${pinnedByName}` : 'Pinned'}</span>
				{/if}
				{#if item.review}<span class={chip} style="background: rgba(59, 130, 246, 0.2); color: #3b82f6;">Review</span>{/if}
				{#if showScores && open}
					{#if item.listPriority !== null}
						<span class="{chip} tron-text-secondary bg-[var(--color-tron-bg-tertiary)]" title="Priority">{item.listPriority}</span>
					{:else}
						<span class="{chip} border border-[var(--color-tron-border)] tron-text-muted">New</span>
					{/if}
				{/if}
				{#if due}
					<span class="text-xs" style={overdue ? 'color: var(--color-tron-red);' : 'color: var(--color-tron-text-secondary);'}>Due {fmtDay(due)}</span>
				{/if}
				{#if status === 'holding'}<span class="tron-text-muted text-xs capitalize">{sourceLabel}</span>{/if}
				{#if item.pendingPlacement && item.plannedFor}<span class={chip} style="background: rgba(59, 130, 246, 0.2); color: #3b82f6;" data-chip="tonight">Tonight → {people.find((p) => p._id === item.plannedFor?._id)?.displayName || item.plannedFor.username}</span>{/if}
				{#if item.flagged}<span class={chip} style="background: color-mix(in srgb, var(--color-tron-red) 20%, transparent); color: var(--color-tron-red);" data-chip="flagged">Flagged</span>{/if}
				{#if item.derivedStatus}<span class={chip} style="background: {LIST_STATUS_META[item.derivedStatus].color}22; color: {LIST_STATUS_META[item.derivedStatus].color};" data-derived-status>Was {LIST_STATUS_META[item.derivedStatus].label}</span>{/if}
				{#if item.deliverables.length}<span class="{chip} tron-text-secondary bg-[var(--color-tron-bg-tertiary)]" title="Deliverables Done">{deliverablesDone}/{item.deliverables.length}</span>{/if}
				{#if item.activeSession}
					<a href="/list/sessions" class="{chip} text-[var(--color-tron-bg-primary)]" style="background: #10b981;">Agent {item.activeSession.status}</a>
				{/if}
				{#if item.needsText}<a href={fixHref(item)} class={needsChip} data-needs={item.needs.join(',')}>{item.needsText}</a>{/if}
			</div>
			{#if status === 'waiting' && (item.waitingOn || item.waitingReason)}
				<p class="mt-1 break-words text-sm" style="color: #f59e0b;">
					{[item.waitingOn, item.waitingReason].filter(Boolean).join(' · ')}
				</p>
			{/if}
			{#if item.review}
				<p class="mt-1 flex flex-wrap gap-x-3 break-words text-sm">
					{#if item.review.ofArchived}
						<span class="tron-text-muted">{item.review.ofTitle ?? 'Original Item'} (archived)</span>
					{:else}
						<a class="tron-text-secondary underline hover:text-[var(--color-tron-cyan)]" href="/list/item/{item.review.ofTaskId}">{item.review.ofTitle ?? 'Original Item'}</a>
					{/if}
					<a class="tron-text-secondary underline hover:text-[var(--color-tron-cyan)]" href="/list/sessions">Open Session</a>
				</p>
			{/if}
			{#if isTriage && open}
				<p class="mt-1 text-sm"><a class="tron-text-secondary underline hover:text-[var(--color-tron-cyan)]" href="/list/holding">Open Holding</a></p>
			{/if}
			{#if item.reviewPending && open}
				<p class="mt-1 text-sm" style="color: #3b82f6;">Agent finished · review pending</p>
			{/if}
			{#if item.managerNote && open}<p class="mt-1 break-words text-sm" style="color: #f59e0b;">{item.managerNote}</p>{/if}
			{#if showScores && open && item.priorityReason}<p class="tron-text-muted mt-1 break-words text-sm">{item.priorityReason}</p>{/if}
		</div>
		{#if onmove && canWrite && !item.managerPinned}
			<div class="flex shrink-0 flex-col gap-1">
				<button type="button" class="{btn} min-h-9 w-11 px-0" disabled={!canMoveUp || busy} onclick={() => onmove?.(item.id, -1)} aria-label="Move Up">▲</button>
				<button type="button" class="{btn} min-h-9 w-11 px-0" disabled={!canMoveDown || busy} onclick={() => onmove?.(item.id, 1)} aria-label="Move Down">▼</button>
			</div>
		{/if}
		{#if canWrite && inlineActions}
			<div class="ml-auto flex flex-none flex-wrap items-center justify-end gap-2" data-row-actions>
				{@render actions()}
			</div>
		{/if}
	</div>

	{#if canWrite}
		{#if !inlineActions}
			<div class="mt-3 flex flex-wrap items-center gap-2" data-row-actions>
				{@render actions()}
			</div>
		{/if}

		<!-- SPAWN SLOT: the Sessions package's button (PRD 07). Shown on open items only. -->
		{#if open && !item.review}
			<div class="mt-2" data-slot="spawn">
				<SpawnButton {item} />
			</div>
		{/if}
		<!-- /SPAWN SLOT -->

		{#if panel === 'more'}
			<div class="mt-2 flex flex-wrap gap-2 border-t border-[var(--color-tron-border)] pt-2">
				{#if open && status !== 'on_list'}
					<button type="button" class={btn} onclick={() => send({ status: 'on_list' })}>Back To On List</button>
				{/if}
				{#if status === 'waiting'}
					<button type="button" class={btn} onclick={() => openPanel('wait')}>Waiting On…</button>
				{/if}
				{#if status === 'holding' && !item.goal}
					{#if goals.length}<button type="button" class={btn} onclick={() => openPanel('attach')} data-action="attach-goal">Attach To Goal</button>{/if}
					{#if looseTab}
						<button type="button" class={btn} disabled={working} onclick={() => setGoalFields({ horizon: looseHorizon === 'next' ? 'later' : 'next' })} data-action="move-horizon">{looseHorizon === 'next' ? 'Move To Later' : 'Move To Next'}</button>
					{/if}
					{#if looseTab === 'flagged' || item.flagged}
						<button type="button" class={btn} disabled={working} onclick={() => setGoalFields({ laterReviewed: true })} data-action="keep">Keep</button>
					{/if}
				{/if}
				{#if status !== 'holding'}
					<button type="button" class={btn} onclick={() => openPanel('give')}>Give To…</button>
					<button type="button" class={btn} onclick={() => send({ assigneeId: null })}>To Holding</button>
				{/if}
				{#if status !== 'dropped' && status !== 'done' && !item.review}
					<button type="button" class={btn} onclick={() => openPanel('next')} data-action="done-next">Done, Next…</button>
				{/if}
				{#if status !== 'dropped' && status !== 'done'}
					<button type="button" class={btn} onclick={() => openPanel('drop')}>Drop…</button>
				{/if}
				{#if isManager && open}
					<button type="button" class={btn} onclick={() => send({ patch: { managerPinned: !item.managerPinned } })}>{item.managerPinned ? 'Unpin' : 'Pin'}</button>
				{/if}
				<button type="button" class={btn} onclick={() => openPanel('edit')}>Edit</button>
				<button type="button" class={btn} onclick={() => openPanel('deliverables')}>Deliverables</button>
				<a class={btn} href="/list/item/{item.id}">Open Detail</a>
			</div>
		{:else if panel === 'attach'}
			<form class="mt-2 flex flex-wrap gap-2 border-t border-[var(--color-tron-border)] pt-2" onsubmit={(e) => { e.preventDefault(); if (attachTo) setGoalFields({ goalId: attachTo }); }} data-panel="attach-goal">
				<select class="{field} min-w-0 flex-1 basis-48" aria-label="Goal" bind:value={attachTo}>
					<option value="" disabled>Goal</option>
					{#each goals as g (g.id)}
						<option value={g.id}>{goalLabel(g)}</option>
					{/each}
				</select>
				<button type="submit" class={btnPrimary} disabled={!attachTo || working}>Attach</button>
				<button type="button" class={btn} onclick={() => (panel = null)}>Cancel</button>
			</form>
		{:else if panel === 'deliverables'}
			<div class="mt-2 space-y-2 border-t border-[var(--color-tron-border)] pt-2">
				<Deliverables {item} {canWrite} {onreplace} {onerror} />
				<button type="button" class={btn} onclick={() => (panel = null)}>Close</button>
			</div>
		{:else if panel === 'reviewdone'}
			<div class="mt-2 flex flex-wrap items-center gap-2 border-t border-[var(--color-tron-border)] pt-2">
				<p class="tron-text-secondary min-w-0 flex-1 basis-48 break-words text-sm">Mark “{item.review?.ofTitle ?? 'the original item'}” done too?</p>
				<button type="button" class={btnPrimary} onclick={() => send({ status: 'done', closeOriginal: true })}>Yes</button>
				<button type="button" class={btn} onclick={() => send({ status: 'done' })}>No</button>
				<button type="button" class={btn} onclick={() => (panel = null)}>Cancel</button>
			</div>
		{:else if panel === 'wait'}
			<form class="mt-2 flex flex-wrap gap-2 border-t border-[var(--color-tron-border)] pt-2" onsubmit={(e) => { e.preventDefault(); send({ status: 'waiting', waitingOn }); }}>
				<input class="{field} min-w-0 flex-1 basis-48" type="text" maxlength="120" placeholder="Waiting On" aria-label="Waiting On" bind:value={waitingOn} />
				<button type="submit" class={btnPrimary}>Wait</button>
				<button type="button" class={btn} onclick={() => (panel = null)}>Cancel</button>
			</form>
		{:else if panel === 'next'}
			<form class="mt-2 flex flex-wrap gap-2 border-t border-[var(--color-tron-border)] pt-2" onsubmit={doneNext} data-panel="done-next">
				<input class="{field} min-w-0 flex-1 basis-48" type="text" maxlength="200" placeholder="Next Task" aria-label="Next Task" autocomplete="off" bind:value={nextTitle} use:focusOnOpen />
				<button type="submit" class={btnPrimary} disabled={!nextTitle.trim()}>Save</button>
				<button type="button" class={btn} onclick={() => (panel = null)}>Cancel</button>
			</form>
		{:else if panel === 'drop'}
			<form class="mt-2 flex flex-wrap gap-2 border-t border-[var(--color-tron-border)] pt-2" onsubmit={(e) => { e.preventDefault(); send({ status: 'dropped', reason }); }}>
				<input class="{field} min-w-0 flex-1 basis-48" type="text" maxlength="500" placeholder="Reason" aria-label="Reason" bind:value={reason} />
				<button type="submit" class={btnPrimary}>Drop</button>
				<button type="button" class={btn} onclick={() => (panel = null)}>Cancel</button>
			</form>
		{:else if panel === 'give'}
			<form class="mt-2 flex flex-wrap gap-2 border-t border-[var(--color-tron-border)] pt-2" onsubmit={give}>
				<select class="{field} min-w-0 flex-1 basis-48" aria-label="Give To" bind:value={giveTo}>
					<option value="" disabled>Person</option>
					{#each giveChoices as p (p._id)}
						<option value={p._id}>{personName(p)}</option>
					{/each}
				</select>
				{#if isManager}
					<label class="tron-text-secondary flex min-h-11 items-center gap-2 text-sm">
						<input type="checkbox" bind:checked={givePin} />
						And Pin
					</label>
					<input class="{field} min-w-0 flex-1 basis-full" type="text" maxlength="200" placeholder="Note" aria-label="Note" bind:value={giveNote} />
				{/if}
				<button type="submit" class={btnPrimary} disabled={!giveTo}>Give</button>
				<button type="button" class={btn} onclick={() => (panel = null)}>Cancel</button>
			</form>
		{:else if panel === 'edit'}
			<form class="mt-2 space-y-2 border-t border-[var(--color-tron-border)] pt-2" onsubmit={saveEdit}>
				<label class="tron-text-muted block text-xs">Title
					<input class={field} type="text" bind:value={edit.title} aria-invalid={!!titleError} />
				</label>
				{#if titleError}<p class="text-sm" style="color: var(--color-tron-red);" role="alert">{titleError}</p>{/if}
				<label class="tron-text-muted block text-xs">Description
					<textarea class="{field} py-2" rows="3" bind:value={edit.description}></textarea>
				</label>
				<div class="grid grid-cols-2 gap-2">
					<label class="tron-text-muted block text-xs">Project
						<input class={field} type="text" bind:value={edit.project} />
					</label>
					<label class="tron-text-muted block text-xs">Due Date
						<input class={field} type="date" bind:value={edit.dueDate} />
					</label>
					<label class="tron-text-muted block text-xs">Work Mode
						<select class={field} bind:value={edit.workMode}>
							<option value="either">Either</option>
							<option value="agent">{modeLabel('agent', 'Agent')}</option>
							<option value="hands_on">{modeLabel('hands_on', 'Hands On')}</option>
						</select>
					</label>
				</div>
				<div class="space-y-1">
					<p class="tron-text-muted text-xs">Work Area</p>
					<WorkAreaPicker bind:value={edit.workArea} tags={item.tags} allowed={allowedWorkAreas} id="work-area-{item.id}" />
				</div>
				<label class="tron-text-muted block text-xs">Tags
					<input class={field} type="text" bind:value={edit.tags} />
				</label>
				<label class="tron-text-muted block text-xs">Reviewer
					<select class={field} bind:value={edit.reviewerId}>
						<option value="">None</option>
						{#each people as p (p._id)}
							<option value={p._id}>{personName(p)}</option>
						{/each}
					</select>
				</label>
				{#if isManager}
					<label class="tron-text-secondary flex min-h-11 items-center gap-2 text-sm">
						<input type="checkbox" class="h-5 w-5" bind:checked={edit.pinned} />
						Pinned
					</label>
				{/if}
				<div class="flex gap-2">
					<button type="submit" class={btnPrimary} disabled={!!titleError}>Save</button>
					<button type="button" class={btn} onclick={() => (panel = null)}>Cancel</button>
				</div>
			</form>
		{/if}
	{/if}
</div>

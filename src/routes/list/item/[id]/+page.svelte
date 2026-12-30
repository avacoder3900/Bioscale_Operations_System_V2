<script lang="ts">
	// Item detail (hub PRD 05 §8). Phone-first single column. No process, sizing or limit controls.
	import { onMount, tick } from 'svelte';
	import { invalidateAll } from '$app/navigation';
	import { LIST_STATUS_META, type ListStatus } from '$lib/shared/list-status';
	import ListBanner from '$lib/components/list/ListBanner.svelte';
	import Deliverables from '$lib/components/list/Deliverables.svelte';
	import ItemGoalLine from '$lib/components/list/ItemGoalLine.svelte';
	import type { GoalRef } from '$lib/shared/goals';
	import SpawnButton from '$lib/components/hub/SpawnButton.svelte';
	import StationPhoto from '$lib/components/routine/StationPhoto.svelte';
	import WorkAreaPicker from '$lib/components/hub/WorkAreaPicker.svelte';
	import { WORK_AREA_LABEL, isWorkArea } from '$lib/components/hub/work-areas';
	import {
		addComment,
		addLink,
		btn,
		btnPrimary,
		changeItem,
		chip,
		field,
		needsChip,
		optimisticItem,
		personName,
		removeLink,
		saveItemExtras,
		titleProblem,
		type ItemChange,
		type ListItem,
		type MissingKind,
		type Person
	} from '$lib/components/list/list-client';

	type Link = {
		linkId: string;
		taskId: string;
		label: string;
		note: string | null;
		direction: 'declared' | 'derived';
		trackingNumber: string | null;
		title: string;
		listStatus: ListStatus | null;
	};
	type ChainRef = { id: string; trackingNumber: string | null; title: string };
	type Comment = { id: string; content: string; createdAt: string | null; author: string | null };
	type Activity = { id: string; label: string; text: string; createdAt: string | null; createdBy: string | null };
	type Session = {
		id: string;
		status: string;
		sessionName: string | null;
		workArea: string;
		requestedBy: { username: string } | null;
		forUser: { username: string } | null;
		requestedAt: string | null;
		endedAt: string | null;
		lastNote: string | null;
		error: string | null;
		branch: string | null;
		receipt: { summary: string | null; endedReason: string | null; commits: string[]; filesChanged: number | null } | null;
	};
	type TrailEntry = { at: string | null; kind: 'handoff' | 'progress' | 'question' | 'answer' | 'start'; sessionName: string | null; requestedBy: string | null; toSessionName?: string; text: string };
	const TRAIL_LABEL: Record<TrailEntry['kind'], string> = { handoff: 'Handoff', progress: 'Progress', question: 'Question', answer: 'Answer', start: 'Start' };
	type Git = { sessions: number; commits: number; filesChanged: number; branches: string[]; text: string | null };

	let { data } = $props();
	const detail = $derived(data.detail);
	const people = $derived(data.people as Person[]);
	const canWrite = $derived(data.canWrite as boolean);
	const trail = $derived((data.trail as TrailEntry[] | undefined) ?? []);

	// Local copies so a change shows at once; re-synced whenever the load re-runs.
	// svelte-ignore state_referenced_locally
	let item = $state<ListItem | null>((data.detail?.item as ListItem | undefined) ?? null);
	// svelte-ignore state_referenced_locally
	let links = $state<Link[]>((data.detail?.links as Link[] | undefined) ?? []);
	// svelte-ignore state_referenced_locally
	let comments = $state<Comment[]>((data.detail?.comments as Comment[] | undefined) ?? []);
	// svelte-ignore state_referenced_locally
	let finalOutput = $state<string>(data.detail?.finalOutput ?? '');
	// svelte-ignore state_referenced_locally
	let description = $state<string>(data.detail?.item?.description ?? '');
	$effect(() => {
		item = (detail?.item as ListItem | undefined) ?? null;
		links = (detail?.links as Link[] | undefined) ?? [];
		comments = (detail?.comments as Comment[] | undefined) ?? [];
		finalOutput = detail?.finalOutput ?? '';
		description = detail?.item?.description ?? '';
	});
	const chain = $derived((detail?.chain as { before: ChainRef[]; after: ChainRef[] } | undefined) ?? { before: [], after: [] });
	const activity = $derived((detail?.activity as Activity[] | undefined) ?? []);
	const sessions = $derived((detail?.sessions as Session[] | undefined) ?? []);
	const git = $derived((detail?.git as Git | undefined) ?? null);
	const archived = $derived(detail?.archived === true);

	let error = $state<string | null>(null);
	let busy = $state(false);
	type Panel = null | 'wait' | 'drop' | 'give' | 'edit' | 'next';
	let panel = $state<Panel>(null);
	let waitingOn = $state('');
	let reason = $state('');
	// "Done, next…" (PRD 14 B): one text box; Enter saves.
	let nextTitle = $state('');
	const focusOnOpen = (el: HTMLElement) => el.focus();
	let giveTo = $state('');
	let edit = $state({ title: '', description: '', project: '', tags: '', dueDate: '', workMode: 'either', estimateDays: '', workArea: 'none', pinned: false });
	let comment = $state('');
	let linkRef = $state('');
	let linkType = $state('relates_to');
	let activityOpen = $state(false);

	const status = $derived<ListStatus>(item?.listStatus ?? 'holding');
	const open = $derived(status === 'on_list' || status === 'doing' || status === 'waiting');
	const closed = $derived(status === 'done' || status === 'dropped');
	const mine = $derived(item?.assignee?._id === data.me.id);
	const owner = $derived(item?.assignee ? people.find((p) => p._id === item!.assignee!._id) : null);
	const titleError = $derived(titleProblem(edit.title));
	const editable = $derived(canWrite && !archived);
	const card = 'space-y-2 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-3';
	const heading = 'tron-text-secondary text-sm font-bold uppercase tracking-wide';
	const when = (iso: string | null) =>
		iso ? new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
	const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
	const statusStyle = (s: ListStatus) => `background: ${LIST_STATUS_META[s].color}22; color: ${LIST_STATUS_META[s].color};`;
	const liveSession = (s: string) => ['requested', 'claimed', 'starting', 'running'].includes(s);

	/** Optimistic: show the change, take the server's item, or put the old one back with the message. */
	async function send(change: ItemChange) {
		if (!item || busy) return;
		const before = item;
		panel = null;
		busy = true;
		item = optimisticItem(item, change, { meId: data.me.id, people });
		const res = await changeItem(before.id, change);
		busy = false;
		if (!res.ok) {
			item = before;
			error = res.error;
			return;
		}
		item = res.data.item;
		await invalidateAll();
	}
	function openPanel(p: Panel) {
		if (!item) return;
		if (p === 'wait') waitingOn = item.waitingOn ?? '';
		if (p === 'drop') reason = '';
		if (p === 'next') nextTitle = '';
		if (p === 'give') giveTo = '';
		if (p === 'edit') {
			edit = {
				title: item.title,
				description: item.description ?? '',
				project: item.project ?? '',
				tags: item.tags.join(', '),
				dueDate: item.dueDate ? item.dueDate.slice(0, 10) : '',
				workMode: item.workMode,
				estimateDays: item.estimateDays === null ? '' : String(item.estimateDays),
				workArea: item.workArea,
				pinned: item.managerPinned
			};
		}
		panel = panel === p ? null : p;
	}
	function saveEdit(e: SubmitEvent) {
		e.preventDefault();
		if (titleError || !item) return;
		send({
			patch: {
				title: edit.title,
				description: edit.description,
				project: edit.project,
				tags: edit.tags.split(',').map((t) => t.trim()).filter(Boolean),
				dueDate: edit.dueDate || null,
				workMode: edit.workMode,
				estimateDays: String(edit.estimateDays ?? '').trim() === '' ? null : Number(edit.estimateDays),
				workArea: edit.workArea,
				...(data.isManager && edit.pinned !== item.managerPinned ? { managerPinned: edit.pinned } : {})
			}
		});
	}
	function doneNext(e: SubmitEvent) {
		e.preventDefault();
		const title = nextTitle.trim();
		if (!titleProblem(title)) send({ followUp: { title } });
	}
	async function run<T>(call: Promise<{ ok: true; data: T } | { ok: false; error: string }>): Promise<T | null> {
		busy = true;
		const res = await call;
		busy = false;
		if (!res.ok) {
			error = res.error;
			return null;
		}
		return res.data;
	}
	async function saveFinal(e: SubmitEvent) {
		e.preventDefault();
		if (item && (await run(saveItemExtras(item.id, { finalOutput })))) await invalidateAll();
	}
	function saveDescription(e: SubmitEvent) {
		e.preventDefault();
		if (item) send({ patch: { description } });
	}
	/** PRD 14 A2: put the cursor on a missing part. The title is edited in the Details form; steps are the Deliverables section. */
	async function focusFix(kind: MissingKind) {
		if (kind === 'clear_title' && panel !== 'edit') openPanel('edit');
		await tick();
		const el = document.querySelector<HTMLElement>(`[data-fix="${kind}"]`);
		el?.scrollIntoView({ block: 'center' });
		el?.focus();
	}
	onMount(() => {
		const fix = data.fix as MissingKind | null;
		if (fix && editable && item?.needs.includes(fix)) focusFix(fix);
	});
	async function archive() {
		if (item && (await run(saveItemExtras(item.id, { archive: true })))) await invalidateAll();
	}
	async function postComment(e: SubmitEvent) {
		e.preventDefault();
		const text = comment.trim();
		if (!item || !text) return;
		const out = await run(addComment(item.id, text));
		if (!out) return;
		comments = [...comments, out.comment];
		comment = '';
		await invalidateAll();
	}
	async function postLink(e: SubmitEvent) {
		e.preventDefault();
		if (!item || !linkRef.trim()) return;
		const out = await run(addLink<Link>(item.id, { taskId: linkRef.trim(), type: linkType }));
		if (!out) return;
		links = out.links;
		linkRef = '';
	}
	async function dropLink(l: Link) {
		if (!item) return;
		const out = await run(removeLink<Link>(item.id, l.linkId));
		if (out) links = out.links;
	}
</script>

<ListBanner bind:message={error} />

{#if !item}
	<p class="tron-text-muted py-8 text-center text-sm" data-item-missing>
		Item not found. <a class="underline" href="/list">My List</a>
	</p>
{:else}
	{#if archived}
		<div class="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2" style="border-color: #f59e0b; color: #f59e0b;" role="status" data-archived>
			<span class="text-sm font-semibold">Archived</span>
			{#if canWrite}
				<button type="button" class={btn} disabled={busy} onclick={() => send({ status: 'on_list' })}>Reopen</button>
			{/if}
		</div>
	{/if}

	<section class={card} data-item-id={item.id}>
		<h2 class="tron-text-primary break-words text-xl font-bold leading-snug">{item.title}</h2>
		<div class="flex flex-wrap items-center gap-1.5">
			{#if item.trackingNumber}<span class="tron-text-muted text-xs">{item.trackingNumber}</span>{/if}
			<span class={chip} style={statusStyle(status)} data-status={status}>{LIST_STATUS_META[status].label}</span>
			{#if item.daysOnList >= 1 && open}<span class="{chip} tron-text-secondary bg-[var(--color-tron-bg-tertiary)]">{item.daysOnList}d</span>{/if}
			{#if item.routine}<span class={chip} style="background: rgba(168, 85, 247, 0.2); color: #a855f7;">{item.routine.kind === 'pm' ? 'PM' : item.routine.kind === 'supply' ? 'Supply' : 'Cleaning'}</span>{/if}
			{#if item.managerPinned}<span class={chip} style="background: rgba(245, 158, 11, 0.2); color: #f59e0b;">{item.pinnedBy ? `Pinned By ${item.pinnedBy}` : 'Pinned'}</span>{/if}
			{#if item.review}<span class={chip} style="background: rgba(59, 130, 246, 0.2); color: #3b82f6;">Review</span>{/if}
			{#if item.needsText}
				{#if editable}
					<button type="button" class={needsChip} onclick={() => focusFix(item!.needs[0])} data-needs={item.needs.join(',')}>{item.needsText}</button>
				{:else}
					<span class={needsChip} data-needs={item.needs.join(',')}>{item.needsText}</span>
				{/if}
			{/if}
		</div>
		{#if status === 'waiting' && (item.waitingOn || item.waitingReason)}
			<p class="break-words text-sm" style="color: #f59e0b;">{[item.waitingOn, item.waitingReason].filter(Boolean).join(' · ')}</p>
		{/if}
		{#if status === 'dropped' && detail?.declineReason}<p class="tron-text-muted break-words text-sm">{detail.declineReason}</p>{/if}
		{#if item.managerNote && open}<p class="break-words text-sm" style="color: #f59e0b;">{item.managerNote}</p>{/if}
		{#if item.priorityReason && open}<p class="tron-text-muted break-words text-sm">{item.priorityReason}</p>{/if}
		{#if item.review}
			<p class="text-sm">
				<a class="tron-text-secondary underline hover:text-[var(--color-tron-cyan)]" href="/list/item/{item.review.ofTaskId}">{item.review.ofTitle ?? 'Original Item'}</a>
			</p>
		{/if}

		{#snippet chainLine(label: string, refs: ChainRef[], arrow: string)}
			<p class="tron-text-secondary flex flex-wrap items-center gap-x-1.5 gap-y-1 break-words text-sm" data-chain={label === 'Follows' ? 'before' : 'after'}>
				<span class="font-semibold">{label}</span>
				{#each refs as r, i (r.id)}
					{#if i > 0}<span class="tron-text-muted" aria-hidden="true">{arrow}</span>{/if}
					<a class="underline hover:text-[var(--color-tron-cyan)]" href="/list/item/{r.id}" title={r.title}>{r.trackingNumber ?? r.title}</a>
				{/each}
			</p>
		{/snippet}
		{#if chain.before.length}{@render chainLine('Follows', chain.before, '←')}{/if}
		{#if chain.after.length}{@render chainLine('Followed By', chain.after, '→')}{/if}

		<p class="tron-text-secondary text-sm" data-owner>
			{#if item.assignee}
				<a class="underline hover:text-[var(--color-tron-cyan)]" href={mine ? '/list' : `/list/person/${item.assignee._id}`}>{owner ? personName(owner) : item.assignee.username}</a>
			{:else}
				<a class="underline hover:text-[var(--color-tron-cyan)]" href="/list/holding">{item.goal ? 'Queued' : 'Loose Work'}</a>
			{/if}
		</p>
		<ItemGoalLine {item} {people} choices={(data.goalChoices as GoalRef[] | undefined) ?? []} canEdit={editable && data.canSetGoal === true} onerror={(m) => (error = m)} />

		{#if editable}
			<div class="flex flex-wrap items-center gap-2 pt-1">
				{#if closed}
					<button type="button" class={btnPrimary} disabled={busy} onclick={() => send({ status: 'on_list' })}>Reopen</button>
					<button type="button" class={btn} disabled={busy} onclick={archive}>Archive</button>
				{:else}
					{#if status !== 'doing'}<button type="button" class={btnPrimary} disabled={busy} onclick={() => send({ status: 'doing' })}>Start</button>{/if}
					<button type="button" class={status === 'doing' ? btnPrimary : btn} disabled={busy} onclick={() => send({ status: 'done' })}>Done</button>
					{#if open && status !== 'on_list'}<button type="button" class={btn} disabled={busy} onclick={() => send({ status: 'on_list' })}>Back To On List</button>{/if}
					{#if !item.review}<button type="button" class={btn} disabled={busy} onclick={() => openPanel('next')} data-action="done-next">Done, Next…</button>{/if}
					<button type="button" class={btn} disabled={busy} onclick={() => openPanel('wait')}>{status === 'waiting' ? 'Waiting On…' : 'Wait'}</button>
					<button type="button" class={btn} disabled={busy} onclick={() => openPanel('drop')}>Drop…</button>
				{/if}
				{#if !mine}<button type="button" class={btn} disabled={busy} onclick={() => send({ assigneeId: 'me' })}>Take</button>{/if}
				<button type="button" class={btn} disabled={busy} onclick={() => openPanel('give')}>Give To…</button>
				{#if item.assignee}<button type="button" class={btn} disabled={busy} onclick={() => send({ assigneeId: null })}>To Holding</button>{/if}
			</div>
			{#if panel === 'wait'}
				<form class="flex flex-wrap gap-2 border-t border-[var(--color-tron-border)] pt-2" onsubmit={(e) => { e.preventDefault(); send({ status: 'waiting', waitingOn }); }}>
					<input class="{field} min-w-0 flex-1 basis-48" type="text" maxlength="120" placeholder="Waiting On" aria-label="Waiting On" bind:value={waitingOn} />
					<button type="submit" class={btnPrimary}>Wait</button>
					<button type="button" class={btn} onclick={() => (panel = null)}>Cancel</button>
				</form>
			{:else if panel === 'next'}
				<form class="flex flex-wrap gap-2 border-t border-[var(--color-tron-border)] pt-2" onsubmit={doneNext} data-panel="done-next">
					<input class="{field} min-w-0 flex-1 basis-48" type="text" maxlength="200" placeholder="Next Task" aria-label="Next Task" autocomplete="off" bind:value={nextTitle} use:focusOnOpen />
					<button type="submit" class={btnPrimary} disabled={!nextTitle.trim()}>Save</button>
					<button type="button" class={btn} onclick={() => (panel = null)}>Cancel</button>
				</form>
			{:else if panel === 'drop'}
				<form class="flex flex-wrap gap-2 border-t border-[var(--color-tron-border)] pt-2" onsubmit={(e) => { e.preventDefault(); send({ status: 'dropped', reason }); }}>
					<input class="{field} min-w-0 flex-1 basis-48" type="text" maxlength="500" placeholder="Reason" aria-label="Reason" bind:value={reason} />
					<button type="submit" class={btnPrimary}>Drop</button>
					<button type="button" class={btn} onclick={() => (panel = null)}>Cancel</button>
				</form>
			{:else if panel === 'give'}
				<form class="flex flex-wrap gap-2 border-t border-[var(--color-tron-border)] pt-2" onsubmit={(e) => { e.preventDefault(); if (giveTo) send({ assigneeId: giveTo }); }}>
					<select class="{field} min-w-0 flex-1 basis-48" aria-label="Give To" bind:value={giveTo}>
						<option value="" disabled>Person</option>
						{#each people.filter((p) => p._id !== item?.assignee?._id) as p (p._id)}
							<option value={p._id}>{personName(p)}</option>
						{/each}
					</select>
					<button type="submit" class={btnPrimary} disabled={!giveTo}>Give</button>
					<button type="button" class={btn} onclick={() => (panel = null)}>Cancel</button>
				</form>
			{/if}
			{#if open && !item.review}
				<div data-slot="spawn"><SpawnButton {item} /></div>
			{/if}
		{/if}
	</section>

	<section class={card} data-section="details">
		<div class="flex items-center justify-between gap-2">
			<h3 class={heading}>Details</h3>
			{#if editable}<button type="button" class={btn} onclick={() => openPanel('edit')}>{panel === 'edit' ? 'Cancel' : 'Edit'}</button>{/if}
		</div>
		{#if panel === 'edit'}
			<form class="space-y-2" onsubmit={saveEdit}>
				<label class="tron-text-muted block text-xs">Title
					<input class={field} type="text" bind:value={edit.title} aria-invalid={!!titleError} data-fix="clear_title" />
				</label>
				{#if titleError}<p class="text-sm" style="color: var(--color-tron-red);" role="alert">{titleError}</p>{/if}
				<label class="tron-text-muted block text-xs">Description
					<textarea class="{field} py-2" rows="4" bind:value={edit.description}></textarea>
				</label>
				<div class="grid grid-cols-2 gap-2">
					<label class="tron-text-muted block text-xs">Project
						<input class={field} type="text" bind:value={edit.project} />
					</label>
					<label class="tron-text-muted block text-xs">Due Date
						<input class={field} type="date" bind:value={edit.dueDate} />
					</label>
				</div>
				<label class="tron-text-muted block text-xs">Tags
					<input class={field} type="text" bind:value={edit.tags} />
				</label>
				<label class="tron-text-muted block text-xs">Work Mode
					<select class={field} bind:value={edit.workMode}>
						<option value="either">Either</option>
						<option value="agent">Agent</option>
						<option value="hands_on">Hands On</option>
					</select>
				</label>
				<label class="tron-text-muted block text-xs">Estimate (days)
					<input class={field} type="number" min="0.05" max="60" step="0.05" inputmode="decimal" data-field="estimateDays" bind:value={edit.estimateDays} />
				</label>
				<div class="space-y-1">
					<p class="tron-text-muted text-xs">Work Area</p>
					<WorkAreaPicker bind:value={edit.workArea} tags={item.tags} allowed={data.allowedWorkAreas} />
				</div>
				{#if data.isManager}
					<label class="tron-text-secondary flex min-h-11 items-center gap-2 text-sm">
						<input type="checkbox" class="h-5 w-5" bind:checked={edit.pinned} />
						Pinned
					</label>
				{/if}
				<button type="submit" class={btnPrimary} disabled={!!titleError || busy}>Save</button>
			</form>
		{:else}
			{#if editable}
				<form class="space-y-2" onsubmit={saveDescription} data-inline="description">
					<textarea class="{field} py-2" rows="3" maxlength="4000" placeholder="Description" aria-label="Description" data-fix="description" bind:value={description}></textarea>
					<button type="submit" class={btn} disabled={busy || description.trim() === (item.description ?? '')}>Save</button>
				</form>
			{:else if item.description}
				<p class="tron-text-primary whitespace-pre-wrap break-words text-sm">{item.description}</p>
			{/if}
			<StationPhoto routine={item.routine} />
			<dl class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
				<dt class="tron-text-muted">Project</dt>
				<dd class="tron-text-primary break-words">{item.project ?? '—'}</dd>
				<dt class="tron-text-muted">Tags</dt>
				<dd class="tron-text-primary break-words">{item.tags.join(', ') || '—'}</dd>
				<dt class="tron-text-muted">Due</dt>
				<dd class="tron-text-primary">{item.dueDate ? day(item.dueDate) : '—'}</dd>
				<dt class="tron-text-muted">Work Mode</dt>
				<dd class="tron-text-primary">{item.workMode === 'agent' ? 'Agent' : item.workMode === 'hands_on' ? 'Hands On' : 'Either'}</dd>
				<dt class="tron-text-muted">Estimate</dt>
				<dd class="tron-text-primary" data-estimate>{item.estimateDays === null ? '—' : `${item.estimateDays} d`}{item.effortDays !== null && item.effortDays !== item.estimateDays ? ` · ${item.effortDays} d hands on` : ''}</dd>
				<dt class="tron-text-muted">Work Area</dt>
				<dd class="tron-text-primary">{isWorkArea(item.workArea) ? WORK_AREA_LABEL[item.workArea] : 'None'}</dd>
				<dt class="tron-text-muted">Source</dt>
				<dd class="tron-text-primary break-words capitalize">{!item.source || item.source === 'list' ? 'Manual' : item.source.replace(/[-_:]/g, ' ')}</dd>
				{#if detail?.createdAt}
					<dt class="tron-text-muted">Created</dt>
					<dd class="tron-text-primary">{when(detail.createdAt)}{detail.createdBy ? ` · ${detail.createdBy}` : ''}</dd>
				{/if}
				{#if detail?.parent}
					<dt class="tron-text-muted">Parent</dt>
					<dd><a class="tron-text-primary underline" href="/list/item/{detail.parent.id}">{detail.parent.trackingNumber ?? ''} {detail.parent.title}</a></dd>
				{/if}
			</dl>
		{/if}
	</section>

	{#if detail?.spike}
		<section class={card} data-section="spike">
			<h3 class={heading}>Spike</h3>
			<p class="tron-text-primary whitespace-pre-wrap break-words text-sm">{detail.spike.question}</p>
			{#if detail.spike.outcome}<p class="tron-text-secondary whitespace-pre-wrap break-words text-sm">{detail.spike.outcome}</p>{/if}
		</section>
	{/if}

	<section class={card} data-section="final-output">
		<h3 class={heading}>Done When</h3>
		{#if editable}
			<form class="space-y-2" onsubmit={saveFinal}>
				<textarea class="{field} py-2" rows="2" maxlength="2000" placeholder="Done When" aria-label="Done When" data-fix="done_when" bind:value={finalOutput}></textarea>
				<button type="submit" class={btn} disabled={busy || finalOutput.trim() === (detail?.finalOutput ?? '')}>Save</button>
			</form>
		{:else}
			<p class="tron-text-primary whitespace-pre-wrap break-words text-sm">{finalOutput || '—'}</p>
		{/if}
	</section>

	<section class={card} data-section="deliverables" data-fix="steps" tabindex="-1">
		<h3 class={heading}>Deliverables</h3>
		<Deliverables {item} canWrite={editable} onreplace={(next) => (item = next)} onerror={(m) => (error = m)} />
	</section>

	<section class={card} data-section="links">
		<h3 class={heading}>Links</h3>
		{#if links.length === 0}<p class="tron-text-muted text-sm">No links yet.</p>{/if}
		<ul class="space-y-2">
			{#each links as l (l.linkId + l.direction)}
				<li class="flex flex-wrap items-center gap-2 text-sm">
					<span class="{chip} tron-text-secondary shrink-0 bg-[var(--color-tron-bg-tertiary)]">{l.label}</span>
					<a class="tron-text-primary min-w-0 flex-1 basis-40 break-words underline" href="/list/item/{l.taskId}">{l.trackingNumber ?? ''} {l.title}</a>
					{#if l.listStatus}<span class="{chip} shrink-0" style={statusStyle(l.listStatus)}>{LIST_STATUS_META[l.listStatus].label}</span>{/if}
					{#if editable && l.direction === 'declared'}
						<button type="button" class="{btn} shrink-0 px-2" disabled={busy} onclick={() => dropLink(l)} aria-label="Remove Link To {l.title}">Remove</button>
					{/if}
				</li>
			{/each}
		</ul>
		{#if editable}
			<form class="flex flex-wrap gap-2" onsubmit={postLink}>
				<select class="{field} w-auto flex-none" aria-label="Link Type" bind:value={linkType}>
					<option value="relates_to">Relates To</option>
					<option value="blocks">Blocks</option>
					<option value="blocked_by">Blocked By</option>
				</select>
				<input class="{field} min-w-0 flex-1 basis-32" type="text" placeholder="TASK-123" aria-label="Item Number" bind:value={linkRef} autocomplete="off" />
				<button type="submit" class={btn} disabled={busy || !linkRef.trim()}>Add</button>
			</form>
		{/if}
	</section>

	<section class={card} data-section="comments">
		<h3 class={heading}>Comments</h3>
		{#if comments.length === 0}<p class="tron-text-muted text-sm">No comments yet.</p>{/if}
		<ul class="space-y-2">
			{#each comments as c (c.id)}
				<li class="text-sm">
					<p class="tron-text-muted text-xs">{c.author ?? 'Unknown'} · {when(c.createdAt)}</p>
					<p class="tron-text-primary whitespace-pre-wrap break-words">{c.content}</p>
				</li>
			{/each}
		</ul>
		{#if editable}
			<form class="space-y-2" onsubmit={postComment}>
				<textarea class="{field} py-2" rows="2" maxlength="4000" placeholder="Add A Comment" aria-label="Add A Comment" bind:value={comment}></textarea>
				<button type="submit" class={btn} disabled={busy || !comment.trim()}>Comment</button>
			</form>
		{/if}
	</section>

	{#if trail.length}
		<section class={card} data-section="trail">
			<h3 class={heading}>Session Trail</h3>
			<ul class="space-y-2">
				{#each trail as t, i (i)}
					<li class="text-sm" data-trail-kind={t.kind}>
						<p class="tron-text-muted flex flex-wrap items-center gap-1.5 text-xs">
							<span class={chip} style="background: var(--color-tron-bg-tertiary); color: var(--color-tron-text-secondary);">{TRAIL_LABEL[t.kind]}</span>
							<span class="break-all font-mono">{t.sessionName ?? 'Unknown'}</span>
							{#if t.toSessionName}<span class="break-all">To <span class="font-mono">{t.toSessionName}</span></span>{/if}
							{#if t.requestedBy}<span>{t.requestedBy}</span>{/if}
							<span>{when(t.at)}</span>
						</p>
						<p class="tron-text-primary whitespace-pre-wrap break-words">{t.text}</p>
					</li>
				{/each}
			</ul>
		</section>
	{/if}

	<section class={card} data-section="sessions">
		<div class="flex items-center justify-between gap-2">
			<h3 class={heading}>Sessions</h3>
			<a class="tron-text-secondary text-sm underline hover:text-[var(--color-tron-cyan)]" href="/list/sessions">All Sessions</a>
		</div>
		{#if sessions.length === 0}<p class="tron-text-muted text-sm">No sessions yet.</p>{/if}
		{#if git?.text}
			<p class="tron-text-secondary text-sm" data-git-summary>{git.text}</p>
			{#if git.branches.length}<p class="tron-text-muted break-all text-xs" data-git-branches>{git.branches.length === 1 ? 'Branch' : 'Branches'}: <span class="font-mono">{git.branches.join(', ')}</span></p>{/if}
		{/if}
		<ul class="space-y-2">
			{#each sessions as s (s.id)}
				<li class="text-sm">
					<p class="flex flex-wrap items-center gap-1.5">
						<span class={chip} style={liveSession(s.status) ? 'background: #10b981; color: var(--color-tron-bg-primary);' : 'background: var(--color-tron-bg-tertiary); color: var(--color-tron-text-secondary);'}>{s.status}</span>
						<span class="tron-text-primary break-all">{s.sessionName ?? s.id}</span>
					</p>
					<p class="tron-text-muted text-xs">
						{s.requestedBy?.username ?? 'Unknown'}{s.forUser && s.forUser.username !== s.requestedBy?.username ? ` for ${s.forUser.username}` : ''} · {when(s.requestedAt)}
						{#if isWorkArea(s.workArea) && s.workArea !== 'none'} · {WORK_AREA_LABEL[s.workArea]}{/if}
					</p>
					{#if s.branch || s.receipt}
						<p class="tron-text-muted break-all text-xs" data-session-git>
							{#if s.branch}<span class="font-mono">{s.branch}</span>{/if}
							{#if s.receipt}{s.branch ? ' · ' : ''}{s.receipt.commits.length} {s.receipt.commits.length === 1 ? 'commit' : 'commits'} · {s.receipt.filesChanged ?? 0} {s.receipt.filesChanged === 1 ? 'file' : 'files'} changed{s.receipt.endedReason ? ` · ${s.receipt.endedReason.replace(/_/g, ' ')}` : ''}{/if}
						</p>
					{/if}
					{#if s.receipt?.commits.length}
						<ul class="tron-text-secondary list-inside list-disc break-words font-mono text-xs" data-session-commits>
							{#each s.receipt.commits as c, i (i)}<li>{c}</li>{/each}
						</ul>
					{/if}
					{#if s.receipt?.summary ?? s.error ?? s.lastNote}
						<p class="tron-text-secondary break-words text-xs">{s.receipt?.summary ?? s.error ?? s.lastNote}</p>
					{/if}
				</li>
			{/each}
		</ul>
	</section>

	<section class={card} data-section="activity">
		<button type="button" class="{heading} flex min-h-11 w-full items-center gap-2 text-left" aria-expanded={activityOpen} onclick={() => (activityOpen = !activityOpen)}>
			Activity
			<span class="tron-text-muted text-xs font-medium">{activity.length}</span>
			<span class="tron-text-muted ml-auto text-xs font-medium normal-case">{activityOpen ? 'Hide' : 'Show'}</span>
		</button>
		{#if activityOpen}
			<ul class="space-y-2">
				{#each activity as a (a.id)}
					<li class="text-sm">
						<p class="tron-text-primary break-words"><span class="font-semibold">{a.label}</span>{a.text ? ` · ${a.text}` : ''}</p>
						<p class="tron-text-muted text-xs">{a.createdBy ?? 'Unknown'} · {when(a.createdAt)}</p>
					</li>
				{/each}
			</ul>
		{/if}
	</section>
{/if}

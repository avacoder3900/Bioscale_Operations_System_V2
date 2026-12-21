<script lang="ts">
	// KBV2 — the people board (branch test/kanban-v2). One column per person;
	// columns and cards reorder by drag or by the arrow buttons (touch). Memos
	// (recorded, uploaded or typed) are parsed into a plan, reviewed, applied.
	import { invalidateAll } from '$app/navigation';
	import KanbanModal from '$lib/components/kanban/KanbanModal.svelte';
	import { STATUS_META, type KanbanStatus } from '$lib/shared/kanban-status';

	let { data } = $props();

	// The load returns a JSON round-trip (untyped), so the shapes are restated here.
	type Deliverable = { id: string; title: string; status: 'pending' | 'in_progress' | 'done'; note: string | null };
	type Task = {
		id: string;
		trackingNumber: string | null;
		title: string;
		status: KanbanStatus;
		project: string | null;
		finalOutput: string | null;
		deliverables: Deliverable[];
		dueDate: string | null;
		blockedReason: string | null;
		assigneeId: string | null;
	};
	type Column = { userId: string; username: string; name: string; tasks: Task[] };
	type Person = { id: string; username: string; name: string; openTasks: number };
	const unassigned = $derived(data.unassigned as Task[]);
	const availableUsers = $derived(data.availableUsers as Person[]);

	// Local copy so a drag shows instantly; re-synced whenever the load re-runs.
	let columns = $state<Column[]>([]);
	$effect(() => {
		columns = data.columns;
	});

	let busy = $state(false);
	let banner = $state<{ kind: 'error' | 'ok'; text: string } | null>(null);

	async function post(url: string, body: unknown): Promise<any | null> {
		busy = true;
		try {
			const res = await fetch(url, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(body)
			});
			const out = await res.json().catch(() => ({}));
			if (!res.ok) {
				banner = { kind: 'error', text: out?.error ?? out?.message ?? `Request failed (${res.status})` };
				return null;
			}
			return out;
		} catch {
			banner = { kind: 'error', text: 'Network error. Nothing was saved.' };
			return null;
		} finally {
			busy = false;
		}
	}
	const board = (body: Record<string, unknown>) => post('/api/kanban/people', body);

	// ---- ordering -----------------------------------------------------------
	type Drag = { kind: 'col'; userId: string } | { kind: 'task'; userId: string; taskId: string } | null;
	let drag = $state<Drag>(null);
	let overKey = $state<string | null>(null);

	function move<T>(list: T[], from: number, to: number): T[] {
		const next = [...list];
		const [item] = next.splice(from, 1);
		next.splice(Math.max(0, Math.min(to, next.length)), 0, item);
		return next;
	}

	async function saveColumnOrder(next: Column[]) {
		columns = next;
		await board({ op: 'reorderColumns', userIds: next.map((c) => c.userId) });
		await invalidateAll();
	}
	function shiftColumn(userId: string, delta: number) {
		const i = columns.findIndex((c) => c.userId === userId);
		const j = i + delta;
		if (i < 0 || j < 0 || j >= columns.length) return;
		void saveColumnOrder(move(columns, i, j));
	}

	async function saveTaskOrder(userId: string, tasks: Task[]) {
		columns = columns.map((c) => (c.userId === userId ? { ...c, tasks } : c));
		await board({ op: 'reorderTasks', userId, taskIds: tasks.map((t) => t.id) });
		await invalidateAll();
	}
	function shiftTask(userId: string, taskId: string, delta: number) {
		const col = columns.find((c) => c.userId === userId);
		if (!col) return;
		const i = col.tasks.findIndex((t) => t.id === taskId);
		const j = i + delta;
		if (i < 0 || j < 0 || j >= col.tasks.length) return;
		void saveTaskOrder(userId, move(col.tasks, i, j));
	}

	function dropOnColumn(target: Column) {
		const d = drag;
		drag = null;
		overKey = null;
		if (!d || d.kind !== 'col' || d.userId === target.userId) return;
		const from = columns.findIndex((c) => c.userId === d.userId);
		const to = columns.findIndex((c) => c.userId === target.userId);
		if (from < 0 || to < 0) return;
		void saveColumnOrder(move(columns, from, to));
	}
	function dropOnTask(col: Column, target: Task) {
		const d = drag;
		drag = null;
		overKey = null;
		// Cards move within their own column only; changing owner is an edit.
		if (!d || d.kind !== 'task' || d.userId !== col.userId || d.taskId === target.id) return;
		const from = col.tasks.findIndex((t) => t.id === d.taskId);
		const to = col.tasks.findIndex((t) => t.id === target.id);
		if (from < 0 || to < 0) return;
		void saveTaskOrder(col.userId, move(col.tasks, from, to));
	}

	// ---- card actions -------------------------------------------------------
	const NEXT_DELIVERABLE: Record<string, string> = { pending: 'in_progress', in_progress: 'done', done: 'pending' };
	const DELIVERABLE_LABEL: Record<string, string> = { pending: 'Pending', in_progress: 'In Progress', done: 'Done' };

	async function cycleDeliverable(task: Task, d: Deliverable) {
		if (!data.canWrite) return;
		await board({ op: 'setDeliverable', taskId: task.id, deliverableId: d.id, status: NEXT_DELIVERABLE[d.status] });
		await invalidateAll();
	}

	let blocking = $state<{ task: Task; reason: string } | null>(null);
	async function setStatus(task: Task, to: string, reason?: string) {
		if (to === task.status) return;
		if (to === 'blocked' && !reason) {
			blocking = { task, reason: '' };
			return;
		}
		const out = await board({ op: 'setStatus', taskId: task.id, to, reason });
		if (out) banner = null;
		await invalidateAll();
	}
	const STATUS_CHOICES: { value: KanbanStatus; label: string }[] = [
		{ value: 'wip', label: 'In Progress' },
		{ value: 'review', label: 'In Review' },
		{ value: 'blocked', label: 'Blocked' },
		{ value: 'done', label: 'Done' }
	];

	// ---- task modal ---------------------------------------------------------
	type TaskForm = {
		taskId: string | null;
		title: string;
		assignee: string;
		project: string;
		finalOutput: string;
		dueDate: string;
		deliverables: { id?: string; title: string }[];
	};
	let taskForm = $state<TaskForm | null>(null);

	function openNewTask(userId = '') {
		taskForm = {
			taskId: null,
			title: '',
			assignee: userId,
			project: '',
			finalOutput: '',
			dueDate: '',
			deliverables: [{ title: '' }, { title: '' }, { title: '' }]
		};
	}
	function openEditTask(t: Task) {
		taskForm = {
			taskId: t.id,
			title: t.title,
			assignee: t.assigneeId ?? '',
			project: t.project ?? '',
			finalOutput: t.finalOutput ?? '',
			dueDate: t.dueDate ? String(t.dueDate).slice(0, 10) : '',
			deliverables: t.deliverables.length ? t.deliverables.map((d) => ({ id: d.id, title: d.title })) : [{ title: '' }]
		};
	}
	async function saveTask() {
		if (!taskForm) return;
		const f = taskForm;
		const body = {
			title: f.title,
			assignee: f.assignee || null,
			project: f.project,
			finalOutput: f.finalOutput,
			dueDate: f.dueDate || null
		};
		const out = f.taskId
			? await board({ op: 'updateTask', taskId: f.taskId, ...body, deliverables: f.deliverables })
			: await board({ op: 'createTask', ...body, deliverables: f.deliverables.map((d) => d.title) });
		if (!out) return;
		taskForm = null;
		banner = null;
		await invalidateAll();
	}

	// ---- people modal -------------------------------------------------------
	let peopleOpen = $state(false);
	let newUser = $state({ username: '', firstName: '', lastName: '', email: '', password: '' });

	async function addPerson(userId: string) {
		if (await board({ op: 'addColumn', userId })) await invalidateAll();
	}
	async function removePerson(userId: string) {
		if (await board({ op: 'removeColumn', userId })) await invalidateAll();
	}
	async function createUser() {
		const out = await board({ op: 'createUser', ...newUser });
		if (!out) return;
		newUser = { username: '', firstName: '', lastName: '', email: '', password: '' };
		banner = { kind: 'ok', text: `Created ${out.username}. Assign a role in Admin before they sign in.` };
		await invalidateAll();
	}

	// ---- memos --------------------------------------------------------------
	type Plan = {
		speaker: string | null;
		memoDate: string | null;
		summary: string;
		newTasks: any[];
		updates: any[];
		unresolved: string[];
	};
	let memoOpen = $state(false);
	let memoText = $state('');
	let memoSource = $state<'voice' | 'upload' | 'text'>('text');
	let memoRecordedAt = $state<string | null>(null);
	let memoStage = $state<'idle' | 'recording' | 'transcribing' | 'parsing' | 'applying'>('idle');
	let memoError = $state<string | null>(null);
	let review = $state<{ memoId: string; memoDate: string; plan: Plan; labels: Record<string, any> } | null>(null);
	let skipNew = $state<Record<number, boolean>>({});
	let skipUpdate = $state<Record<number, boolean>>({});
	let applied = $state<{ results: any[]; unresolved: string[] } | null>(null);
	let autoApply = $state(false);

	$effect(() => {
		autoApply = localStorage.getItem('kbv2-auto-apply') === '1';
	});
	function toggleAuto() {
		autoApply = !autoApply;
		localStorage.setItem('kbv2-auto-apply', autoApply ? '1' : '0');
	}

	let recorder: MediaRecorder | null = null;
	let chunks: Blob[] = [];

	async function startRecording() {
		memoError = null;
		try {
			const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
			chunks = [];
			recorder = new MediaRecorder(stream);
			recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
			recorder.onstop = () => {
				stream.getTracks().forEach((t) => t.stop());
				const blob = new Blob(chunks, { type: recorder?.mimeType || 'audio/webm' });
				void transcribe(blob, 'memo.webm', 'voice', new Date());
			};
			recorder.start();
			memoStage = 'recording';
		} catch {
			memoError = 'Microphone unavailable. Allow microphone access or upload a recording.';
		}
	}
	function stopRecording() {
		recorder?.stop();
	}
	function onUpload(e: Event) {
		const input = e.currentTarget as HTMLInputElement;
		const file = input.files?.[0];
		input.value = '';
		if (!file) return;
		// A memo recorded earlier and uploaded now is dated by the file, not the upload.
		void transcribe(file, file.name, 'upload', new Date(file.lastModified || Date.now()));
	}

	async function transcribe(blob: Blob, name: string, source: 'voice' | 'upload', recordedAt: Date) {
		memoStage = 'transcribing';
		memoError = null;
		try {
			const fd = new FormData();
			fd.append('audio', blob, name);
			const res = await fetch('/api/agent/transcribe', { method: 'POST', body: fd });
			const out = await res.json().catch(() => ({}));
			if (!res.ok || !out.text) {
				memoError = out?.error ?? `Transcription failed (${res.status})`;
				memoStage = 'idle';
				return;
			}
			memoText = out.text;
			memoSource = source;
			memoRecordedAt = recordedAt.toISOString();
			await parseMemo();
		} catch {
			memoError = 'Transcription failed. Check the connection and try again.';
			memoStage = 'idle';
		}
	}

	async function memoPost(body: Record<string, unknown>): Promise<any | null> {
		try {
			const res = await fetch('/api/kanban/memo', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(body)
			});
			const out = await res.json().catch(() => ({}));
			if (!res.ok) {
				memoError = out?.error ?? out?.message ?? `Request failed (${res.status})`;
				return null;
			}
			return out;
		} catch {
			memoError = 'Network error.';
			return null;
		}
	}

	async function parseMemo() {
		if (!memoText.trim()) return;
		memoStage = 'parsing';
		memoError = null;
		applied = null;
		const out = await memoPost({
			action: 'parse',
			transcript: memoText,
			source: memoSource,
			recordedAt: memoRecordedAt ?? new Date().toISOString()
		});
		memoStage = 'idle';
		if (!out) return;
		review = { memoId: out.memoId, memoDate: out.memoDate, plan: out.plan, labels: out.taskLabels ?? {} };
		skipNew = {};
		skipUpdate = {};
		if (autoApply) await applyMemo();
	}

	async function applyMemo() {
		if (!review) return;
		memoStage = 'applying';
		const plan = {
			...review.plan,
			newTasks: review.plan.newTasks.filter((_, i) => !skipNew[i]),
			updates: review.plan.updates.filter((_, i) => !skipUpdate[i])
		};
		const out = await memoPost({ action: 'apply', memoId: review.memoId, plan });
		memoStage = 'idle';
		if (!out) return;
		applied = { results: out.results, unresolved: out.unresolved ?? [] };
		review = null;
		memoText = '';
		memoSource = 'text';
		memoRecordedAt = null;
		await invalidateAll();
	}
	async function discardMemo() {
		if (!review) return;
		await memoPost({ action: 'discard', memoId: review.memoId });
		review = null;
	}

	const fmtDay = (v: string | null) =>
		v ? new Date(v).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : '';
	const doneCount = (t: Task) => t.deliverables.filter((d) => d.status === 'done').length;
	const planCount = $derived(
		review ? review.plan.newTasks.filter((_, i) => !skipNew[i]).length + review.plan.updates.filter((_, i) => !skipUpdate[i]).length : 0
	);
	const MEMO_STATUS_LABEL: Record<string, string> = { in_progress: 'In Progress', blocked: 'Blocked', review: 'In Review', done: 'Done' };

	const btn =
		'rounded-lg border border-[var(--color-tron-border)] px-3 py-1.5 text-sm font-medium text-[var(--color-tron-text-secondary)] hover:border-[var(--color-tron-cyan)] hover:text-[var(--color-tron-cyan)] disabled:opacity-40';
	const btnPrimary =
		'rounded-lg bg-[var(--color-tron-cyan)] px-3 py-1.5 text-sm font-bold text-[var(--color-tron-bg-primary)] hover:opacity-90 disabled:opacity-40';
	const field =
		'w-full rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-primary)] px-3 py-2 text-sm text-[var(--color-tron-text-primary)] focus:border-[var(--color-tron-cyan)] focus:outline-none';
	const iconBtn =
		'flex h-6 w-6 items-center justify-center rounded text-xs text-[var(--color-tron-text-secondary)] hover:bg-[var(--color-tron-bg-tertiary)] hover:text-[var(--color-tron-cyan)] disabled:opacity-30';
</script>

<div class="space-y-5">
	<div class="flex flex-wrap items-center justify-between gap-3">
		<h2 class="tron-text-primary text-2xl font-bold">People Board</h2>
		{#if data.canWrite}
			<div class="flex flex-wrap items-center gap-2">
				<button type="button" class={btn} onclick={() => (memoOpen = !memoOpen)}>Memo</button>
				<button type="button" class={btn} onclick={() => (peopleOpen = true)}>Add Person</button>
				<button type="button" class={btnPrimary} onclick={() => openNewTask()}>New Task</button>
			</div>
		{/if}
	</div>

	{#if banner}
		<div
			class="fixed left-1/2 top-4 z-[60] flex w-[min(40rem,calc(100vw-2rem))] -translate-x-1/2 items-start justify-between gap-3 rounded border bg-[var(--color-tron-bg-secondary)] px-4 py-3 text-sm shadow-lg"
			style={banner.kind === 'error'
				? 'border-color: var(--color-tron-red); color: var(--color-tron-red);'
				: 'border-color: #10b981; color: #10b981;'}
			role="status"
		>
			<span>{banner.text}</span>
			<button type="button" class="shrink-0 text-xs underline" onclick={() => (banner = null)}>Dismiss</button>
		</div>
	{/if}

	<!-- Memo -->
	{#if memoOpen && data.canWrite}
		<section class="space-y-3 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-4">
			<div class="flex flex-wrap items-center gap-2">
				{#if memoStage === 'recording'}
					<button type="button" class={btnPrimary} onclick={stopRecording}>Stop Recording</button>
				{:else}
					<button type="button" class={btn} disabled={memoStage !== 'idle' || !data.voiceConfigured} onclick={startRecording}>
						Record
					</button>
				{/if}
				<label class="{btn} cursor-pointer {memoStage !== 'idle' || !data.voiceConfigured ? 'pointer-events-none opacity-40' : ''}">
					Upload Audio
					<input type="file" accept="audio/*,video/mp4,.m4a,.mp3,.wav,.webm,.ogg" class="hidden" onchange={onUpload} />
				</label>
				<label class="tron-text-muted ml-auto flex cursor-pointer items-center gap-2 text-sm">
					<input type="checkbox" checked={autoApply} onchange={toggleAuto} />
					Apply Automatically
				</label>
			</div>
			<textarea
				class={field}
				rows="4"
				placeholder="Memo Text"
				bind:value={memoText}
				oninput={() => {
					memoSource = 'text';
					memoRecordedAt = null;
				}}
			></textarea>
			<div class="flex flex-wrap items-center gap-3">
				<button
					type="button"
					class={btnPrimary}
					disabled={memoStage !== 'idle' || !memoText.trim() || !data.memoConfigured}
					onclick={parseMemo}
				>
					Parse Memo
				</button>
				{#if memoStage !== 'idle'}
					<span class="tron-text-muted text-sm">
						{memoStage === 'recording'
							? 'Recording…'
							: memoStage === 'transcribing'
								? 'Transcribing…'
								: memoStage === 'parsing'
									? 'Reading the memo…'
									: 'Applying…'}
					</span>
				{/if}
				{#if !data.memoConfigured}
					<span class="text-sm" style="color: var(--color-tron-red);">ANTHROPIC_API_KEY is not set on this server.</span>
				{:else if !data.voiceConfigured}
					<span class="tron-text-muted text-sm">OPENAI_API_KEY is not set, so audio is off. Typed memos work.</span>
				{/if}
			</div>
			{#if memoError}
				<p class="text-sm" style="color: var(--color-tron-red);">{memoError}</p>
			{/if}

			{#if review}
				<div class="space-y-3 border-t border-[var(--color-tron-border)] pt-3">
					<div class="flex flex-wrap items-baseline justify-between gap-2">
						<p class="tron-text-primary text-sm font-bold">{review.plan.summary || 'Memo'}</p>
						<p class="tron-text-muted text-xs">{review.plan.speaker ?? data.me.username} · {fmtDay(review.memoDate)}</p>
					</div>

					{#each review.plan.newTasks as n, i (i)}
						<label class="flex cursor-pointer gap-3 rounded border border-[var(--color-tron-border)] p-3 {skipNew[i] ? 'opacity-40' : ''}">
							<input type="checkbox" class="mt-1" checked={!skipNew[i]} onchange={() => (skipNew[i] = !skipNew[i])} />
							<div class="min-w-0 flex-1 space-y-1">
								<p class="text-[10px] font-bold uppercase tracking-wide" style="color: var(--color-tron-cyan);">New Task</p>
								<p class="tron-text-primary text-sm font-bold">{n.title}</p>
								<p class="tron-text-muted text-xs">
									{n.assignee ?? review.plan.speaker ?? data.me.username}{n.project ? ` · ${n.project}` : ''}{n.dueDate ? ` · Due ${n.dueDate}` : ''}{n.status ? ` · ${MEMO_STATUS_LABEL[n.status]}` : ''}
								</p>
								{#if n.finalOutput}<p class="tron-text-secondary text-xs">{n.finalOutput}</p>{/if}
								{#if n.deliverables.length}
									<ol class="tron-text-secondary list-decimal pl-5 text-xs">
										{#each n.deliverables as d}<li>{d}</li>{/each}
									</ol>
								{/if}
							</div>
						</label>
					{/each}

					{#each review.plan.updates as u, i (i)}
						{@const label = review.labels[u.taskId]}
						<label class="flex cursor-pointer gap-3 rounded border border-[var(--color-tron-border)] p-3 {skipUpdate[i] ? 'opacity-40' : ''}">
							<input type="checkbox" class="mt-1" checked={!skipUpdate[i]} onchange={() => (skipUpdate[i] = !skipUpdate[i])} />
							<div class="min-w-0 flex-1 space-y-1">
								<p class="text-[10px] font-bold uppercase tracking-wide" style="color: #f59e0b;">Update</p>
								<p class="tron-text-primary text-sm font-bold">{label?.number ? `${label.number} · ` : ''}{label?.title ?? u.taskId}</p>
								<p class="tron-text-muted text-xs">
									{label?.owner ?? 'Unassigned'}{u.status ? ` · ${MEMO_STATUS_LABEL[u.status]}` : ''}{u.dueDate ? ` · Due ${u.dueDate}` : ''}
								</p>
								{#if u.note}<p class="tron-text-secondary text-xs">{u.note}</p>{/if}
								{#if u.blockedReason}<p class="text-xs" style="color: var(--color-tron-red);">{u.blockedReason}</p>{/if}
								{#each u.deliverableUpdates as d}
									<p class="tron-text-secondary text-xs">
										<span class="font-bold">{DELIVERABLE_LABEL[d.status]}</span> · {label?.deliverables?.[d.deliverableId] ?? d.deliverableId}{d.note ? ` · ${d.note}` : ''}
									</p>
								{/each}
								{#each u.addDeliverables as d}
									<p class="tron-text-secondary text-xs"><span class="font-bold">Add</span> · {d}</p>
								{/each}
							</div>
						</label>
					{/each}

					{#if !review.plan.newTasks.length && !review.plan.updates.length}
						<p class="tron-text-muted text-sm">Nothing actionable in this memo.</p>
					{/if}
					{#each review.plan.unresolved as q}
						<p class="text-xs" style="color: #f59e0b;">⚠ {q}</p>
					{/each}

					<div class="flex gap-2">
						<button type="button" class={btnPrimary} disabled={memoStage !== 'idle' || planCount === 0} onclick={applyMemo}>
							Apply {planCount}
						</button>
						<button type="button" class={btn} disabled={memoStage !== 'idle'} onclick={discardMemo}>Discard</button>
					</div>
				</div>
			{/if}

			{#if applied}
				<div class="space-y-1 border-t border-[var(--color-tron-border)] pt-3">
					{#each applied.results as r}
						<p class="text-xs">
							<span class="tron-text-primary font-bold">{r.title}</span>
							<span class="tron-text-muted"> · {r.done.join(', ') || 'No change'}</span>
							{#each r.problems as p}<span style="color: var(--color-tron-red);"> · {p}</span>{/each}
						</p>
					{/each}
					{#each applied.unresolved as q}
						<p class="text-xs" style="color: #f59e0b;">⚠ {q}</p>
					{/each}
				</div>
			{/if}

			{#if data.memos.length}
				<div class="space-y-1 border-t border-[var(--color-tron-border)] pt-3">
					<p class="tron-text-muted text-[10px] font-bold uppercase tracking-wide">Recent Memos</p>
					{#each data.memos as m (m.id)}
						<p class="tron-text-secondary truncate text-xs">
							{fmtDay(m.memoDate)} · {m.speaker ?? ''} · {m.summary}
							{#if m.status === 'parsed'}<span style="color: #f59e0b;"> · Not Applied</span>{/if}
							{#if m.problems}<span style="color: var(--color-tron-red);"> · {m.problems} problem(s)</span>{/if}
						</p>
					{/each}
				</div>
			{/if}
		</section>
	{/if}

	<!-- Columns -->
	{#if !columns.length}
		<div class="rounded-lg border border-dashed border-[var(--color-tron-border)] p-10 text-center">
			<p class="tron-text-muted text-sm">No one is on the board.</p>
		</div>
	{:else}
		<div class="flex gap-4 overflow-x-auto pb-4">
			{#each columns as col, ci (col.userId)}
				{@const open = col.tasks.filter((t) => t.status !== 'done')}
				<section
					class="flex w-80 shrink-0 flex-col rounded-lg border bg-[var(--color-tron-bg-secondary)]"
					style="border-color: {overKey === `col:${col.userId}` ? 'var(--color-tron-cyan)' : 'var(--color-tron-border)'};"
					ondragover={(e) => {
						if (drag?.kind === 'col') {
							e.preventDefault();
							overKey = `col:${col.userId}`;
						}
					}}
					ondrop={(e) => {
						if (drag?.kind === 'col') {
							e.preventDefault();
							dropOnColumn(col);
						}
					}}
					role="group"
					aria-label={col.name}
				>
					<header
						class="flex items-center justify-between gap-2 border-b border-[var(--color-tron-border)] px-3 py-2 {data.canWrite ? 'cursor-grab' : ''}"
						draggable={data.canWrite}
						ondragstart={() => (drag = { kind: 'col', userId: col.userId })}
						ondragend={() => {
							drag = null;
							overKey = null;
						}}
						role="group"
					>
						<div class="min-w-0">
							<p class="tron-text-primary truncate text-sm font-bold">{col.name}</p>
							<p class="tron-text-muted text-[10px] uppercase tracking-wide">{open.length} Open</p>
						</div>
						{#if data.canWrite}
							<div class="flex shrink-0 items-center gap-0.5">
								<button type="button" class={iconBtn} disabled={ci === 0} onclick={() => shiftColumn(col.userId, -1)} aria-label="Move Column Left" title="Move Column Left">◀</button>
								<button type="button" class={iconBtn} disabled={ci === columns.length - 1} onclick={() => shiftColumn(col.userId, 1)} aria-label="Move Column Right" title="Move Column Right">▶</button>
								<button type="button" class={iconBtn} onclick={() => openNewTask(col.userId)} aria-label="New Task" title="New Task">+</button>
								<button type="button" class={iconBtn} onclick={() => removePerson(col.userId)} aria-label="Remove Column" title="Remove Column">×</button>
							</div>
						{/if}
					</header>

					<div class="flex flex-col gap-2 p-2">
						{#each col.tasks as t, ti (t.id)}
							{@const meta = STATUS_META[t.status]}
							<article
								class="rounded-md border bg-[var(--color-tron-bg-primary)] p-3 {t.status === 'done' ? 'opacity-60' : ''}"
								style="border-color: {overKey === `task:${t.id}` ? 'var(--color-tron-cyan)' : 'var(--color-tron-border)'};"
								draggable={data.canWrite}
								ondragstart={(e) => {
									e.stopPropagation();
									drag = { kind: 'task', userId: col.userId, taskId: t.id };
								}}
								ondragend={() => {
									drag = null;
									overKey = null;
								}}
								ondragover={(e) => {
									if (drag?.kind === 'task' && drag.userId === col.userId) {
										e.preventDefault();
										overKey = `task:${t.id}`;
									}
								}}
								ondrop={(e) => {
									if (drag?.kind === 'task') {
										e.preventDefault();
										e.stopPropagation();
										dropOnTask(col, t);
									}
								}}
							>
								<div class="flex items-start justify-between gap-2">
									<a href="/kanban/task/{t.id}" class="tron-text-primary min-w-0 text-sm font-bold hover:underline">{t.title}</a>
									{#if data.canWrite}
										<div class="flex shrink-0 items-center gap-0.5">
											<button type="button" class={iconBtn} disabled={ti === 0} onclick={() => shiftTask(col.userId, t.id, -1)} aria-label="Move Task Up" title="Move Task Up">▲</button>
											<button type="button" class={iconBtn} disabled={ti === col.tasks.length - 1} onclick={() => shiftTask(col.userId, t.id, 1)} aria-label="Move Task Down" title="Move Task Down">▼</button>
										</div>
									{/if}
								</div>

								<div class="mt-1.5 flex flex-wrap items-center gap-1.5">
									<span class="rounded-full px-2 py-0.5 text-[10px] font-bold" style="background: {meta.color}26; color: {meta.color};">{meta.label}</span>
									{#if t.project}
										<span class="rounded-full bg-[var(--color-tron-bg-tertiary)] px-2 py-0.5 text-[10px] text-[var(--color-tron-text-secondary)]">{t.project}</span>
									{/if}
									{#if t.dueDate}<span class="tron-text-muted text-[10px]">Due {fmtDay(t.dueDate)}</span>{/if}
									{#if t.trackingNumber}<span class="tron-text-muted ml-auto text-[10px]">{t.trackingNumber}</span>{/if}
								</div>

								{#if t.finalOutput}
									<p class="tron-text-secondary mt-2 text-xs">{t.finalOutput}</p>
								{/if}
								{#if t.status === 'blocked' && t.blockedReason}
									<p class="mt-1 text-xs" style="color: var(--color-tron-red);">{t.blockedReason}</p>
								{/if}

								{#if t.deliverables.length}
									<div class="mt-2 h-1 w-full overflow-hidden rounded-full bg-[var(--color-tron-bg-tertiary)]">
										<div class="h-full rounded-full" style="width: {(doneCount(t) / t.deliverables.length) * 100}%; background: #10b981;"></div>
									</div>
									<ul class="mt-2 space-y-1">
										{#each t.deliverables as d (d.id)}
											<li>
												<button
													type="button"
													class="flex w-full items-start gap-2 text-left text-xs"
													disabled={!data.canWrite || busy}
													onclick={() => cycleDeliverable(t, d)}
													title={DELIVERABLE_LABEL[d.status]}
												>
													<span
														class="mt-0.5 flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-sm border text-[9px] font-bold"
														style={d.status === 'done'
															? 'border-color: #10b981; background: #10b981; color: var(--color-tron-bg-primary);'
															: d.status === 'in_progress'
																? 'border-color: #f59e0b; color: #f59e0b;'
																: 'border-color: var(--color-tron-border);'}
													>{d.status === 'done' ? '✓' : d.status === 'in_progress' ? '•' : ''}</span>
													<span class="min-w-0">
														<span class={d.status === 'done' ? 'tron-text-muted line-through' : 'tron-text-secondary'}>{d.title}</span>
														{#if d.note}<span class="tron-text-muted block">{d.note}</span>{/if}
													</span>
												</button>
											</li>
										{/each}
									</ul>
								{/if}

								{#if data.canWrite}
									<div class="mt-3 flex items-center gap-2">
										<select
											class="min-w-0 flex-1 rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] px-2 py-1 text-xs text-[var(--color-tron-text-secondary)]"
											aria-label="Status"
											value={t.status}
											disabled={busy}
											onchange={(e) => {
												const to = e.currentTarget.value;
												e.currentTarget.value = t.status;
												void setStatus(t, to);
											}}
										>
											{#if !STATUS_CHOICES.some((c) => c.value === t.status)}
												<option value={t.status}>{meta.label}</option>
											{/if}
											{#each STATUS_CHOICES as c}<option value={c.value}>{c.label}</option>{/each}
										</select>
										<button type="button" class="text-xs text-[var(--color-tron-text-secondary)] hover:text-[var(--color-tron-cyan)]" onclick={() => openEditTask(t)}>Edit</button>
									</div>
								{/if}
							</article>
						{/each}
						{#if !col.tasks.length}
							<p class="tron-text-muted px-2 py-6 text-center text-xs">No tasks.</p>
						{/if}
					</div>
				</section>
			{/each}
		</div>
	{/if}

	<!-- Unassigned -->
	{#if unassigned.length}
		<section class="rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-4">
			<p class="tron-text-primary mb-2 text-sm font-bold">Unassigned · {unassigned.length}</p>
			<ul class="max-h-64 space-y-1 overflow-y-auto">
				{#each unassigned as t (t.id)}
					<li class="flex items-center justify-between gap-3 text-sm">
						<a href="/kanban/task/{t.id}" class="tron-text-secondary min-w-0 truncate hover:underline">{t.trackingNumber ? `${t.trackingNumber} · ` : ''}{t.title}</a>
						{#if data.canWrite}
							<button type="button" class="shrink-0 text-xs text-[var(--color-tron-text-secondary)] hover:text-[var(--color-tron-cyan)]" onclick={() => openEditTask(t)}>Assign</button>
						{/if}
					</li>
				{/each}
			</ul>
		</section>
	{/if}
</div>

<!-- Task modal -->
{#if taskForm}
	<KanbanModal title={taskForm.taskId ? 'Edit Task' : 'New Task'} onclose={() => (taskForm = null)} maxWidth="max-w-xl">
		<form
			class="space-y-3"
			onsubmit={(e) => {
				e.preventDefault();
				void saveTask();
			}}
		>
			<label class="block space-y-1">
				<span class="tron-text-muted text-xs font-bold uppercase tracking-wide">Title</span>
				<input class={field} bind:value={taskForm.title} required />
			</label>
			<div class="grid gap-3 sm:grid-cols-2">
				<label class="block space-y-1">
					<span class="tron-text-muted text-xs font-bold uppercase tracking-wide">Person</span>
					<select class={field} bind:value={taskForm.assignee}>
						<option value="">Unassigned</option>
						{#each columns as c (c.userId)}<option value={c.userId}>{c.name}</option>{/each}
						{#each availableUsers as u (u.id)}<option value={u.id}>{u.name}</option>{/each}
					</select>
				</label>
				<label class="block space-y-1">
					<span class="tron-text-muted text-xs font-bold uppercase tracking-wide">Project</span>
					<input class={field} list="kbv2-projects" bind:value={taskForm.project} />
					<datalist id="kbv2-projects">
						{#each data.projects as p}<option value={p}></option>{/each}
					</datalist>
				</label>
			</div>
			<label class="block space-y-1">
				<span class="tron-text-muted text-xs font-bold uppercase tracking-wide">Final Output</span>
				<textarea class={field} rows="2" bind:value={taskForm.finalOutput}></textarea>
			</label>
			<div class="space-y-1">
				<span class="tron-text-muted text-xs font-bold uppercase tracking-wide">Deliverables</span>
				{#each taskForm.deliverables as d, i (i)}
					<div class="flex items-center gap-2">
						<span class="tron-text-muted w-4 text-xs">{i + 1}</span>
						<input class={field} bind:value={d.title} />
						<button
							type="button"
							class={iconBtn}
							aria-label="Remove Deliverable"
							title="Remove Deliverable"
							onclick={() => taskForm && (taskForm.deliverables = taskForm.deliverables.filter((_, j) => j !== i))}
						>×</button>
					</div>
				{/each}
				{#if taskForm.deliverables.length < 6}
					<button type="button" class="text-xs text-[var(--color-tron-cyan)] hover:underline" onclick={() => taskForm && (taskForm.deliverables = [...taskForm.deliverables, { title: '' }])}>
						Add Deliverable
					</button>
				{/if}
			</div>
			<label class="block space-y-1">
				<span class="tron-text-muted text-xs font-bold uppercase tracking-wide">Due Date</span>
				<input type="date" class={field} bind:value={taskForm.dueDate} />
			</label>
			<div class="flex justify-end gap-2 pt-2">
				<button type="button" class={btn} onclick={() => (taskForm = null)}>Cancel</button>
				<button type="submit" class={btnPrimary} disabled={busy || !taskForm.title.trim()}>Save</button>
			</div>
		</form>
	</KanbanModal>
{/if}

<!-- Blocked reason -->
{#if blocking}
	<KanbanModal title="Blocked Reason" onclose={() => (blocking = null)}>
		<form
			class="space-y-3"
			onsubmit={(e) => {
				e.preventDefault();
				const b = blocking;
				blocking = null;
				if (b) void setStatus(b.task, 'blocked', b.reason);
			}}
		>
			<textarea class={field} rows="3" bind:value={blocking.reason} required></textarea>
			<div class="flex justify-end gap-2">
				<button type="button" class={btn} onclick={() => (blocking = null)}>Cancel</button>
				<button type="submit" class={btnPrimary} disabled={!blocking.reason.trim()}>Save</button>
			</div>
		</form>
	</KanbanModal>
{/if}

<!-- People modal -->
{#if peopleOpen}
	<KanbanModal title="Add Person" onclose={() => (peopleOpen = false)} maxWidth="max-w-xl">
		<div class="space-y-4">
			{#if availableUsers.length}
				<ul class="max-h-64 space-y-1 overflow-y-auto">
					{#each availableUsers as u (u.id)}
						<li class="flex items-center justify-between gap-3 rounded px-2 py-1.5 hover:bg-[var(--color-tron-bg-tertiary)]">
							<span class="min-w-0">
								<span class="tron-text-primary text-sm">{u.name}</span>
								<span class="tron-text-muted ml-2 text-xs">{u.openTasks} Open</span>
							</span>
							<button type="button" class={btn} disabled={busy} onclick={() => addPerson(u.id)}>Add</button>
						</li>
					{/each}
				</ul>
			{:else}
				<p class="tron-text-muted text-sm">Everyone is on the board.</p>
			{/if}

			{#if data.canCreateUser}
				<form
					class="space-y-3 border-t border-[var(--color-tron-border)] pt-4"
					onsubmit={(e) => {
						e.preventDefault();
						void createUser();
					}}
				>
					<p class="tron-text-primary text-sm font-bold">New User</p>
					<div class="grid gap-3 sm:grid-cols-2">
						<input class={field} placeholder="First Name" bind:value={newUser.firstName} />
						<input class={field} placeholder="Last Name" bind:value={newUser.lastName} />
						<input class={field} placeholder="Username" bind:value={newUser.username} required autocomplete="off" />
						<input class={field} placeholder="Email" type="email" bind:value={newUser.email} autocomplete="off" />
						<input class="{field} sm:col-span-2" placeholder="Password" type="password" bind:value={newUser.password} required minlength="8" autocomplete="new-password" />
					</div>
					<div class="flex justify-end">
						<button type="submit" class={btnPrimary} disabled={busy}>Create User</button>
					</div>
				</form>
			{/if}
		</div>
	</KanbanModal>
{/if}

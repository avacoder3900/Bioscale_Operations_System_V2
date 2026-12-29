<script lang="ts">
	/**
	 * "Spawn agent" on a list item. Asks for the password again, creates the session
	 * request, then follows the session until it ends. Props: { item } (ListItem).
	 */
	import { onDestroy, onMount } from 'svelte';
	import { page } from '$app/stores';
	import {
		type HubSession,
		STATUS_LABEL,
		type RunnerStatus,
		isLive,
		endedRecently,
		fmtTime,
		previewSessionName,
		loadOverview,
		loadTaskSession,
		spawnSession,
		stopSession
	} from './sessions-client';
	import { getStepUpStatus, passkeysSupported, stepUpWithPasskey, type StepUpStatus } from '$lib/passkeys/client';

	type Item = { id: string; title: string; trackingNumber?: string | null; activeSession?: { id: string; status: string; sessionName: string | null } | null; needs?: string[] };
	let { item }: { item: Item } = $props();

	// The full session once we have fetched it; until then the short form from the list.
	let session = $state<HubSession | null>(null);
	let dismissed = $state(false); // "Spawn again" hides a finished session
	let spawnEnabled = $state<boolean | null>(($page.data as any)?.hub?.spawnEnabled ?? ($page.data as any)?.spawnEnabled ?? null);
	let canSpawn = $state<boolean | null>(($page.data as any)?.hub?.canSpawn ?? ($page.data as any)?.canSpawn ?? null);

	let sheetOpen = $state(false);
	let password = $state('');
	let busy = $state(false);
	let error = $state<string | null>(null);
	let passwordInput = $state<HTMLInputElement | null>(null);

	// The second step (PRD 02 §8): a person with a passkey confirms with it (remembered 12 hours on this
	// browser session); without one, the password on every spawn while the fallback period lasts.
	// `stepUp` is null until the server has said what this person can use.
	let stepUp = $state<StepUpStatus | null>(null);
	let stepUpLoading = $state(false);
	let usePassword = $state(false); // "Use Password Instead"
	const passwordAllowed = $derived(!stepUp || stepUp.methods.includes('password'));
	const confirmedUntil = $derived(stepUp?.validUntil && new Date(stepUp.validUntil).getTime() > Date.now() ? new Date(stepUp.validUntil) : null);
	// ready: passkey confirmed earlier; passkey: prompt for it; password: type it; none: must add a passkey first.
	const mode = $derived<'loading' | 'ready' | 'passkey' | 'password' | 'none'>(
		stepUpLoading
			? 'loading'
			: usePassword && passwordAllowed
				? 'password'
				: confirmedUntil
					? 'ready'
					: stepUp?.hasPasskey
						? 'passkey'
						: passwordAllowed
							? 'password'
							: 'none'
	);
	const timeOf = (d: Date) => d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

	let runner = $state<RunnerStatus | null>(null);
	let copied = $state(false);
	// PRD 07 § 8.1: a finished session shows as "Ended <time>" for an hour, then the button is back to Ready.
	const stale = $derived(!!session && !isLive(session.status) && !endedRecently(session));
	const status = $derived(dismissed || stale ? null : (session?.status ?? item.activeSession?.status ?? null));
	const runnerNote = $derived(
		runner?.silent ? `The Mini has not checked in since ${runner.lastSeenAt ? fmtTime(runner.lastSeenAt) : 'it was set up'}` : null
	);
	const previewName = $derived(
		previewSessionName({ username: ($page.data as any)?.user?.username ?? '', trackingNumber: item.trackingNumber, taskId: item.id, title: item.title })
	);
	async function copyName() {
		if (!sessionName) return;
		try {
			await navigator.clipboard.writeText(sessionName);
			copied = true;
			setTimeout(() => (copied = false), 1500);
		} catch {
			// clipboard not available: the name is on screen to select by hand
		}
	}
	const sessionName = $derived(session?.sessionName ?? item.activeSession?.sessionName ?? null);
	const sessionId = $derived(session?.id ?? item.activeSession?.id ?? null);
	const live = $derived(isLive(status));
	const disabledReason = $derived(
		spawnEnabled === false
			? 'Agent sessions are switched off'
			: canSpawn === false
				? 'You do not have permission to start agent sessions'
				: item.needs?.length
					? 'Fill in what this item needs before starting an agent' // PRD 14 A2; the server refuses too
					: null
	);

	let timer: ReturnType<typeof setInterval> | null = null;
	let alive = true;

	async function refresh() {
		try {
			const data = await loadTaskSession(item.id);
			if (!alive) return;
			spawnEnabled = data.spawnEnabled;
			canSpawn = data.canSpawn;
			runner = data.runner ?? runner;
			if (data.session && (!dismissed || isLive(data.session.status))) {
				session = data.session;
				if (isLive(data.session.status)) dismissed = false;
			}
		} catch {
			// keep the last known state; the next poll tries again
		}
	}

	// Poll every 5 s, only while a session is live.
	$effect(() => {
		if (live && !timer) {
			timer = setInterval(refresh, 5000);
		} else if (!live && timer) {
			clearInterval(timer);
			timer = null;
		}
	});

	onMount(async () => {
		// One shared request tells every button on the page what is live and whether spawn is on.
		try {
			const o = await loadOverview();
			if (!alive) return;
			spawnEnabled = o.spawnEnabled;
			canSpawn = o.canSpawn;
			runner = o.runner ?? null;
			const mine = o.sessions.find((s) => s.taskId === item.id);
			if (mine) session = mine;
		} catch {
			// not signed in or offline: the button stays as the list described it
		}
	});

	onDestroy(() => {
		alive = false;
		if (timer) clearInterval(timer);
	});

	async function openSheet() {
		error = null;
		password = '';
		usePassword = false;
		sheetOpen = true;
		stepUpLoading = true;
		try {
			stepUp = await getStepUpStatus();
		} catch {
			stepUp = null; // unknown: offer the password; the server still decides
		} finally {
			stepUpLoading = false;
		}
		if (mode === 'password') queueMicrotask(() => passwordInput?.focus());
	}

	function choosePassword() {
		usePassword = true;
		error = null;
		queueMicrotask(() => passwordInput?.focus());
	}

	async function confirmSpawn(e: Event) {
		e.preventDefault();
		if (busy || mode === 'loading' || mode === 'none') return;
		if (mode === 'password' && !password) return;
		busy = true;
		error = null;
		try {
			if (mode === 'passkey') {
				if (!passkeysSupported()) throw new Error('This browser does not support passkeys');
				const r = await stepUpWithPasskey();
				if (stepUp) stepUp = { ...stepUp, validUntil: r.validUntil };
			}
			// With a passkey confirmation the body carries no password.
			session = await spawnSession(item.id, mode === 'password' ? password : '');
			dismissed = false;
			sheetOpen = false;
		} catch (err: any) {
			error = err?.message ?? 'Could not start the session';
			if (err?.code === 'spawn_off') spawnEnabled = false;
			if (err?.code === 'no_permission') canSpawn = false;
			if (err?.code === 'STEP_UP_REQUIRED') {
				// The confirmation ran out (or never counted): ask again with what the server allows.
				usePassword = false;
				stepUp = { hasPasskey: !!err.hasPasskey, passkeys: stepUp?.passkeys ?? 0, methods: err.methods ?? ['passkey'], validUntil: null, passwordFallbackUntil: stepUp?.passwordFallbackUntil ?? '' };
			}
			if (err?.status === 409) void refresh();
		} finally {
			password = '';
			busy = false;
		}
	}

	async function stop() {
		if (!sessionId || busy) return;
		busy = true;
		error = null;
		try {
			session = await stopSession(sessionId);
		} catch (err: any) {
			error = err?.message ?? 'Could not stop the session';
		} finally {
			busy = false;
		}
	}

	const btn =
		'rounded-lg border border-[var(--color-tron-border)] px-3 py-1.5 text-sm font-medium text-[var(--color-tron-text-secondary)] hover:border-[var(--color-tron-cyan)] hover:text-[var(--color-tron-cyan)] disabled:cursor-not-allowed disabled:opacity-40';
	const btnPrimary =
		'rounded-lg bg-[var(--color-tron-cyan)] px-3 py-1.5 text-sm font-bold text-[var(--color-tron-bg-primary)] hover:opacity-90 disabled:opacity-40';
</script>

<div class="inline-flex max-w-full flex-col gap-1 text-sm">
	{#if !status}
		<button type="button" class={btn} disabled={!!disabledReason} title={disabledReason ?? 'Start a Claude Code session for this item'} onclick={openSheet}>
			Spawn agent
			{#if runnerNote && !disabledReason}
				<span class="ml-1 inline-block h-2 w-2 rounded-full bg-[var(--color-tron-red)]" title={runnerNote} aria-label={runnerNote}></span>
			{/if}
		</button>
		{#if disabledReason}
			<span class="text-xs text-[var(--color-tron-text-secondary)]">{disabledReason}</span>
		{/if}
	{:else if status === 'running'}
		<div class="rounded-lg border border-[var(--color-tron-cyan)] px-3 py-2">
			<div class="flex flex-wrap items-center gap-2">
				<span class="inline-block h-2 w-2 rounded-full bg-[var(--color-tron-cyan)]" aria-hidden="true"></span>
				<span class="font-medium text-[var(--color-tron-text-primary)]">Agent running</span>
				<button type="button" class={btn} disabled={busy || session?.stopRequested} onclick={stop}>
					{session?.stopRequested ? 'Stopping…' : 'Stop'}
				</button>
			</div>
			{#if sessionName}
				<div class="mt-1 flex flex-wrap items-center gap-2">
					<span class="break-all font-mono text-xs text-[var(--color-tron-text-primary)]">{sessionName}</span>
					<button type="button" class="text-xs underline text-[var(--color-tron-text-secondary)]" onclick={copyName}>{copied ? 'Copied' : 'Copy Name'}</button>
					{#if session?.remoteUrl && /^https:\/\/claude\.ai\//.test(session.remoteUrl)}
						<a class="text-xs underline text-[var(--color-tron-cyan)]" href={session.remoteUrl} target="_blank" rel="noopener noreferrer">Open Session</a>
					{/if}
				</div>
			{/if}
			<div class="mt-1 text-xs text-[var(--color-tron-text-secondary)]">
				Open it in the Claude app → Code → sessions.
			</div>
			{#if session?.lastNote}
				<div class="mt-1 text-xs text-[var(--color-tron-text-secondary)]">{session.lastNote}</div>
			{/if}
		</div>
	{:else if live}
		<div class="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--color-tron-border)] px-3 py-1.5" role="status">
			<span class="inline-block h-3 w-3 animate-spin rounded-full border-2 border-[var(--color-tron-cyan)] border-t-transparent" aria-hidden="true"></span>
			<span class="text-[var(--color-tron-text-secondary)]">{STATUS_LABEL[status] ?? status}…</span>
			<button type="button" class="text-xs underline text-[var(--color-tron-text-secondary)]" disabled={busy || session?.stopRequested} onclick={stop}>
				{session?.stopRequested ? 'Stopping…' : 'Cancel'}
			</button>
		</div>
	{:else}
		<div class="rounded-lg border border-[var(--color-tron-border)] px-3 py-2">
			<div class="flex flex-wrap items-center gap-2">
				<span class="font-medium" style={status === 'failed' ? 'color: var(--color-tron-red);' : 'color: var(--color-tron-text-primary);'}>
					Agent {(STATUS_LABEL[status] ?? status).toLowerCase()}
				</span>
				{#if session?.endedAt}
					<a class="text-xs underline text-[var(--color-tron-text-secondary)]" href={`/list/sessions#${session.id}`}>Ended {fmtTime(session.endedAt)}</a>
				{/if}
				<button type="button" class={btn} disabled={!!disabledReason} title={disabledReason ?? ''} onclick={() => { dismissed = true; openSheet(); }}>
					Spawn again
				</button>
			</div>
			{#if status === 'failed' && session?.error}
				<div class="mt-1 text-xs" style="color: var(--color-tron-red);">{session.error}</div>
			{:else if session?.receipt?.summary}
				<div class="mt-1 line-clamp-3 whitespace-pre-line text-xs text-[var(--color-tron-text-secondary)]">{session.receipt.summary}</div>
			{/if}
		</div>
	{/if}

	{#if error && !sheetOpen}
		<span class="text-xs" style="color: var(--color-tron-red);">{error}</span>
	{/if}
</div>

{#if sheetOpen}
	<div
		class="fixed inset-0 z-[70] flex items-end justify-center bg-black/60 sm:items-center"
		role="presentation"
		onclick={(e) => { if (e.target === e.currentTarget && !busy) sheetOpen = false; }}
		onkeydown={(e) => { if (e.key === 'Escape' && !busy) sheetOpen = false; }}
	>
		<div class="w-full max-w-sm" role="dialog" aria-modal="true" aria-label="Start an agent session">
		<form
			class="w-full space-y-3 rounded-t-xl border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-4 sm:rounded-xl"
			onsubmit={confirmSpawn}
		>
			<div>
				<h3 class="text-base font-bold text-[var(--color-tron-text-primary)]">Start an agent session</h3>
				<p class="mt-1 text-sm text-[var(--color-tron-text-secondary)]">{item.title}</p>
			</div>
			<p class="text-xs text-[var(--color-tron-text-secondary)]">
				Runs on the Mini for up to 24 hours. Open the Claude app, find the session by its name, and work there.
			</p>
			<p class="text-xs text-[var(--color-tron-text-secondary)]">
				Session name: <span class="break-all font-mono text-[var(--color-tron-text-primary)]">{previewName}</span>
			</p>
			{#if runnerNote}
				<p class="text-xs" style="color: var(--color-tron-red);">{runnerNote}</p>
			{/if}
			{#if mode === 'loading'}
				<p class="text-sm text-[var(--color-tron-text-secondary)]" role="status">Checking…</p>
			{:else if mode === 'ready' && confirmedUntil}
				<p class="text-sm text-[var(--color-tron-text-primary)]">Confirmed With Your Passkey Until {timeOf(confirmedUntil)}</p>
			{:else if mode === 'passkey'}
				{#if passwordAllowed}
					<button type="button" class="text-xs underline text-[var(--color-tron-text-secondary)]" disabled={busy} onclick={choosePassword}>
						Use Password Instead
					</button>
				{/if}
			{:else if mode === 'password'}
				<label class="block text-sm text-[var(--color-tron-text-secondary)]">
					Re-Enter Your BIMS Password
					<input
						bind:this={passwordInput}
						bind:value={password}
						type="password"
						autocomplete="current-password"
						required
						class="mt-1 w-full rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-primary)] px-3 py-2 text-sm text-[var(--color-tron-text-primary)] focus:border-[var(--color-tron-cyan)] focus:outline-none"
					/>
				</label>
				{#if stepUp?.hasPasskey}
					<button type="button" class="text-xs underline text-[var(--color-tron-text-secondary)]" disabled={busy} onclick={() => { usePassword = false; error = null; }}>
						Use Passkey Instead
					</button>
				{:else if stepUp}
					<a class="text-xs underline text-[var(--color-tron-text-secondary)]" href="/account#passkeys">Add A Passkey</a>
				{/if}
			{:else}
				<p class="text-sm text-[var(--color-tron-text-primary)]">
					Starting a session needs a passkey.
					<a class="underline" href="/account#passkeys">Add A Passkey</a>
				</p>
			{/if}
			{#if error}
				<p class="text-sm" style="color: var(--color-tron-red);" role="alert">{error}</p>
			{/if}
			<div class="flex justify-end gap-2">
				<button type="button" class={btn} disabled={busy} onclick={() => (sheetOpen = false)}>Cancel</button>
				<button type="submit" class={btnPrimary} disabled={busy || mode === 'loading' || mode === 'none' || (mode === 'password' && !password)}>
					{busy ? (mode === 'passkey' ? 'Waiting For Your Passkey…' : 'Starting…') : mode === 'passkey' ? 'Confirm With Your Passkey' : 'Spawn agent'}
				</button>
			</div>
		</form>
		</div>
	</div>
{/if}

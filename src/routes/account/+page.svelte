<script lang="ts">
	/** /account: Change Password, Passkeys, Your Sessions (PRD 02 §8). */
	import { invalidateAll } from '$app/navigation';
	import { api, passkeysSupported, registerPasskey, removePasskey, renamePasskey, stepUpWithPassword, type ApiError } from '$lib/passkeys/client';

	let { data } = $props();

	const input =
		'mt-1 w-full rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-primary)] px-3 py-2 text-sm text-[var(--color-tron-text-primary)] focus:border-[var(--color-tron-cyan)] focus:outline-none';
	const label = 'block text-sm text-[var(--color-tron-text-secondary)]';
	const btn =
		'min-h-[40px] rounded-lg border border-[var(--color-tron-border)] px-3 py-1.5 text-sm font-medium text-[var(--color-tron-text-secondary)] hover:border-[var(--color-tron-cyan)] hover:text-[var(--color-tron-cyan)] disabled:cursor-not-allowed disabled:opacity-40';
	const btnPrimary =
		'min-h-[40px] rounded-lg bg-[var(--color-tron-cyan)] px-3 py-1.5 text-sm font-bold text-[var(--color-tron-bg-primary)] hover:opacity-90 disabled:opacity-40';
	const card = 'space-y-3 rounded-xl border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-4';
	const fmt = (iso: string | null) =>
		iso ? new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—';

	// ── Change Password ──
	let current = $state('');
	let next = $state('');
	let again = $state('');
	let pwBusy = $state(false);
	let pwError = $state<string | null>(null);
	let pwProblems = $state<string[]>([]);
	let pwDone = $state<string | null>(null);

	async function changePassword(e: Event) {
		e.preventDefault();
		if (pwBusy) return;
		pwError = null;
		pwProblems = [];
		pwDone = null;
		if (next !== again) {
			pwError = 'The two new passwords do not match';
			return;
		}
		pwBusy = true;
		try {
			const r = await api<{ ok: true; sessionsEnded: number }>('POST', '/api/auth/password', { current, next });
			pwDone = r.sessionsEnded ? `Password changed. ${r.sessionsEnded} other session${r.sessionsEnded === 1 ? '' : 's'} signed out.` : 'Password changed.';
			current = next = again = '';
			await invalidateAll();
		} catch (err) {
			const e2 = err as ApiError;
			pwError = e2.message;
			pwProblems = e2.problems ?? [];
		} finally {
			pwBusy = false;
		}
	}

	// ── Passkeys ──
	let pkName = $state('');
	let pkPassword = $state('');
	let pkBusy = $state(false);
	let pkError = $state<string | null>(null);
	let renaming = $state<string | null>(null);
	let renameValue = $state('');
	const supported = $derived(typeof window === 'undefined' ? true : passkeysSupported());
	const atLimit = $derived(data.passkeys.length >= data.maxPasskeys);

	async function addPasskey(e: Event) {
		e.preventDefault();
		if (pkBusy) return;
		pkBusy = true;
		pkError = null;
		try {
			await stepUpWithPassword(pkPassword); // adding a passkey needs the password just now
			await registerPasskey(pkName.trim());
			pkName = '';
			pkPassword = '';
			await invalidateAll();
		} catch (err) {
			pkError = (err as Error).message;
		} finally {
			pkBusy = false;
		}
	}

	async function remove(id: string) {
		if (pkBusy) return;
		pkBusy = true;
		pkError = null;
		try {
			try {
				await removePasskey(id);
			} catch (err) {
				if ((err as ApiError).code !== 'STEP_UP_REQUIRED') throw err;
				if (!pkPassword) throw new Error('Enter your password to remove a passkey');
				await stepUpWithPassword(pkPassword);
				await removePasskey(id);
			}
			pkPassword = '';
			await invalidateAll();
		} catch (err) {
			pkError = (err as Error).message;
		} finally {
			pkBusy = false;
		}
	}

	async function saveName(id: string) {
		if (pkBusy) return;
		pkBusy = true;
		pkError = null;
		try {
			await renamePasskey(id, renameValue);
			renaming = null;
			await invalidateAll();
		} catch (err) {
			pkError = (err as Error).message;
		} finally {
			pkBusy = false;
		}
	}

	// ── Your Sessions ──
	let sBusy = $state(false);
	let sError = $state<string | null>(null);

	async function endSession(id6: string | null) {
		if (sBusy) return;
		sBusy = true;
		sError = null;
		try {
			await api('DELETE', id6 ? `/api/auth/sessions/${id6}` : '/api/auth/sessions?others=1');
			await invalidateAll();
		} catch (err) {
			sError = (err as Error).message;
		} finally {
			sBusy = false;
		}
	}
</script>

<div class="mx-auto max-w-2xl space-y-6 p-4">
	<h1 class="text-xl font-bold text-[var(--color-tron-text-primary)]">Account: {data.username}</h1>

	{#if data.passwordState !== 'ok'}
		<div class="rounded border px-4 py-2 text-sm" style="border-color: var(--color-tron-red); color: var(--color-tron-red);" role="alert">
			⚠ Choose a password of at least {data.minPasswordLength} characters{data.passwordState === 'required' ? ' to continue' : ''}
		</div>
	{/if}

	<section class={card} id="password">
		<h2 class="text-base font-bold text-[var(--color-tron-text-primary)]">Change Password</h2>
		<form class="space-y-3" onsubmit={changePassword}>
			<label class={label}>
				Current Password
				<input class={input} type="password" autocomplete="current-password" required bind:value={current} />
			</label>
			<label class={label}>
				New Password
				<input class={input} type="password" autocomplete="new-password" required minlength={data.minPasswordLength} bind:value={next} />
			</label>
			<label class={label}>
				Repeat New Password
				<input class={input} type="password" autocomplete="new-password" required bind:value={again} />
			</label>
			{#if pwError}
				<p class="text-sm" style="color: var(--color-tron-red);" role="alert">{pwError}</p>
			{/if}
			{#if pwProblems.length}
				<ul class="list-disc pl-5 text-sm" style="color: var(--color-tron-red);">
					{#each pwProblems as problem (problem)}
						<li>{problem}</li>
					{/each}
				</ul>
			{/if}
			{#if pwDone}
				<p class="text-sm text-[var(--color-tron-cyan)]" role="status">{pwDone}</p>
			{/if}
			<button type="submit" class={btnPrimary} disabled={pwBusy || !current || !next || !again}>{pwBusy ? 'Changing…' : 'Change Password'}</button>
		</form>
	</section>

	<section class={card} id="passkeys">
		<h2 class="text-base font-bold text-[var(--color-tron-text-primary)]">Passkeys</h2>
		{#if !data.passkeys.length}
			<p class="text-sm text-[var(--color-tron-text-secondary)]">
				No passkeys.
				{#if data.passwordAllowedForSpawn}
					Spawn needs one from {new Date(data.passwordFallbackUntil).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}.
				{:else}
					Spawn needs one.
				{/if}
			</p>
		{:else}
			<ul class="divide-y divide-[var(--color-tron-border)]">
				{#each data.passkeys as p (p.id)}
					<li class="flex flex-wrap items-center gap-2 py-2">
						{#if renaming === p.id}
							<input class="{input} mt-0 max-w-[14rem]" maxlength="40" bind:value={renameValue} aria-label="Passkey Name" />
							<button type="button" class={btn} disabled={pkBusy || !renameValue.trim()} onclick={() => saveName(p.id)}>Save</button>
							<button type="button" class={btn} disabled={pkBusy} onclick={() => (renaming = null)}>Cancel</button>
						{:else}
							<div class="min-w-0 flex-1">
								<div class="truncate text-sm font-medium text-[var(--color-tron-text-primary)]">{p.name}</div>
								<div class="text-xs text-[var(--color-tron-text-secondary)]">Added {fmt(p.createdAt)} · Last Used {fmt(p.lastUsedAt)}</div>
							</div>
							<button type="button" class={btn} disabled={pkBusy} onclick={() => { renaming = p.id; renameValue = p.name; }}>Rename</button>
							<button type="button" class={btn} disabled={pkBusy} onclick={() => remove(p.id)}>Remove</button>
						{/if}
					</li>
				{/each}
			</ul>
		{/if}

		{#if !supported}
			<p class="text-sm" style="color: var(--color-tron-red);">This browser does not support passkeys</p>
		{/if}
		<form class="space-y-3" onsubmit={addPasskey}>
			<label class={label}>
				Passkey Name
				<input class={input} type="text" maxlength="40" placeholder="Jacob's MacBook" bind:value={pkName} />
			</label>
			<label class={label}>
				Your Password
				<input class={input} type="password" autocomplete="current-password" bind:value={pkPassword} />
			</label>
			{#if pkError}
				<p class="text-sm" style="color: var(--color-tron-red);" role="alert">{pkError}</p>
			{/if}
			<button type="submit" class={btnPrimary} disabled={pkBusy || !supported || atLimit || !pkName.trim() || !pkPassword}>
				{pkBusy ? 'Working…' : atLimit ? `Limit Of ${data.maxPasskeys} Reached` : 'Add Passkey'}
			</button>
		</form>
	</section>

	<section class={card} id="sessions">
		<div class="flex flex-wrap items-center justify-between gap-2">
			<h2 class="text-base font-bold text-[var(--color-tron-text-primary)]">Your Sessions</h2>
			<button type="button" class={btn} disabled={sBusy || data.sessions.length < 2} onclick={() => endSession(null)}>Sign Out Everywhere Else</button>
		</div>
		{#if sError}
			<p class="text-sm" style="color: var(--color-tron-red);" role="alert">{sError}</p>
		{/if}
		<ul class="divide-y divide-[var(--color-tron-border)]">
			{#each data.sessions as s (s.id6)}
				<li class="flex flex-wrap items-center gap-2 py-2">
					<div class="min-w-0 flex-1">
						<div class="truncate text-sm text-[var(--color-tron-text-primary)]" title={s.userAgent ?? ''}>
							{s.userAgent ?? 'Unknown Device'}
							{#if s.current}<span class="ml-1 rounded border border-[var(--color-tron-cyan)] px-1 text-xs text-[var(--color-tron-cyan)]">This Browser</span>{/if}
						</div>
						<div class="text-xs text-[var(--color-tron-text-secondary)]">
							<span class="font-mono">{s.id6}</span> · {s.ip ?? 'Unknown Address'} · Created {fmt(s.createdAt)} · Last Used {fmt(s.lastUsedAt)}
						</div>
					</div>
					{#if !s.current}
						<button type="button" class={btn} disabled={sBusy} onclick={() => endSession(s.id6)}>Sign Out</button>
					{/if}
				</li>
			{/each}
		</ul>
	</section>
</div>

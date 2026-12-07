<script lang="ts">
	/**
	 * Teach ▸ Step Programs (STEP-PROGRAM-1 §10): every compiled program, and the
	 * New Step Program form. Compile resolves today's calibration and settings,
	 * checks the program and opens it.
	 */
	import { enhance } from '$app/forms';
	import { checkLabel } from '$lib/components/step-program/step-view';
	import { CART_CHECK_MAX_AGE_DEFAULT_S, CART_CHECK_MAX_AGE_MAX_S, CART_CHECK_MAX_AGE_MIN_S } from '$lib/step-program/cart-check';

	let { data, form } = $props();

	const BASE = '/manufacturing/cart-mfg/robot-arm/teach/step-programs';
	const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : '');

	let liftMode = $state<'home' | 'safeHeight'>('home');
	let cartCheck = $state<'live' | 'prefetched'>('live');
	let compiling = $state(false);

	const input = 'rounded border border-[var(--color-tron-border)] bg-black/30 px-2 py-1.5 text-[length:var(--sp-list-field-value)]';
	const labelCls = 'flex flex-col gap-1 text-[length:var(--sp-list-field-label)]';
</script>

<div class="mx-auto max-w-7xl space-y-3">
	{#if form?.error}<div class="rounded border border-red-500/40 bg-red-900/20 p-2 text-[length:var(--sp-list-message)] text-red-300">{form.error}</div>{/if}

	<section class="rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] p-4 space-y-3">
		<div class="flex flex-wrap items-center justify-between gap-2">
			<h2 class="text-[length:var(--sp-list-heading)] font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">Step Programs</h2>
			<div class="flex items-center gap-2">
				<span class="rounded border border-[var(--color-tron-cyan)]/50 px-2 py-0.5 text-[length:var(--sp-list-toggle)] font-semibold text-[var(--color-tron-cyan)]">Experimental</span>
				<a href={data.includeArchived ? BASE : `${BASE}?archived=1`}
					class="rounded border border-[var(--color-tron-border)] px-2.5 py-1 text-[length:var(--sp-list-toggle)] hover:border-[var(--color-tron-cyan)]" style="color: var(--color-tron-text-secondary)">
					{data.includeArchived ? 'Hide Archived' : 'Show Archived'}
				</a>
			</div>
		</div>
		{#if data.listError}
			<p class="text-[length:var(--sp-list-message)] text-red-300">{data.listError}</p>
		{:else if data.programs.length === 0}
			<p class="text-[length:var(--sp-list-message)]" style="color: var(--color-tron-text-secondary)">No Step Programs</p>
		{:else}
			<div class="overflow-x-auto">
				<table class="w-full text-left text-[length:var(--sp-list-table)]">
					<thead style="color: var(--color-tron-text-secondary)">
						<tr><th class="pr-3 py-1">Name</th><th class="pr-3">Robot</th><th class="pr-3">Fluid</th><th class="pr-3">Carts</th><th class="pr-3">Check</th><th class="pr-3">Updated</th></tr>
					</thead>
					<tbody>
						{#each data.programs as p (p._id)}
							<tr style="color: var(--color-tron-text)" class={p.archived ? 'opacity-50' : ''}>
								<td class="pr-3 py-1">
									<a href={`${BASE}/${encodeURIComponent(p._id)}`} class="font-semibold text-[var(--color-tron-cyan)] hover:underline">{p.name}</a>
									{#if p.archived}<span class="ml-1 opacity-70">Archived</span>{/if}
								</td>
								<td class="pr-3">{p.robot.name}</td>
								<td class="pr-3">{p.fluid === 'wax' ? 'Wax' : 'Dry'}</td>
								<td class="pr-3 font-mono">{p.carts}</td>
								<td class="pr-3 {p.checkOk ? 'text-green-300' : 'text-red-300'}">{checkLabel(p)}</td>
								<td class="pr-3">{when(p.updatedAt)}</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		{/if}
	</section>

	<section class="rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] p-4 space-y-3">
		<h2 class="text-[length:var(--sp-list-heading)] font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">New Step Program</h2>
		<form method="POST" action="?/compile"
			use:enhance={() => { compiling = true; return async ({ update }) => { compiling = false; await update({ reset: false }); }; }}
			class="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4" style="color: var(--color-tron-text-secondary)">
			<label class={labelCls}>
				Name
				<input name="name" required maxlength="120" class={input} style="color: var(--color-tron-text)" />
			</label>
			<label class={labelCls}>
				Robot
				<select name="robotId" required class={input} style="color: var(--color-tron-text)">
					{#each data.robots as r (r._id)}<option value={r._id} selected={r._id === data.defaultRobotId}>{r.name}</option>{/each}
				</select>
			</label>
			<label class={labelCls}>
				Carts
				<input name="carts" type="number" min="1" max="24" step="1" value="1" required class="{input} font-mono" style="color: var(--color-tron-text)" />
			</label>
			<label class={labelCls}>
				Fluid
				<select name="fluid" class={input} style="color: var(--color-tron-text)">
					<option value="dry" selected>Dry</option>
					<option value="wax">Wax</option>
				</select>
			</label>
			<label class={labelCls}>
				Lift Mode
				<select name="liftMode" bind:value={liftMode} class={input} style="color: var(--color-tron-text)">
					<option value="home">Home</option>
					<option value="safeHeight">Safe Height</option>
				</select>
			</label>
			<label class={labelCls}>
				Safe Travel Z (mm)
				<input name="safeTravelZ" type="number" step="0.1" min="0" disabled={liftMode !== 'safeHeight'} required={liftMode === 'safeHeight'}
					class="{input} font-mono disabled:opacity-40" style="color: var(--color-tron-text)" />
			</label>
			<label class={labelCls}>
				Scan Source
				<select name="scanSource" class={input} style="color: var(--color-tron-text)">
					<option value="ot2-scanner">OT-2 Scanner</option>
					<option value="arm-chute">Arm Chute</option>
				</select>
			</label>
			<label class={labelCls}>
				Cart Check
				<select name="cartCheck" bind:value={cartCheck} class={input} style="color: var(--color-tron-text)">
					<option value="live">Live</option>
					<option value="prefetched">Pre-fetched</option>
				</select>
			</label>
			<label class={labelCls}>
				Snapshot Max Age (s)
				<input name="cartCheckMaxAgeS" type="number" min={CART_CHECK_MAX_AGE_MIN_S} max={CART_CHECK_MAX_AGE_MAX_S} step="1" value={CART_CHECK_MAX_AGE_DEFAULT_S}
					disabled={cartCheck !== 'prefetched'} required={cartCheck === 'prefetched'}
					class="{input} font-mono disabled:opacity-40" style="color: var(--color-tron-text)" />
			</label>
			<label class={labelCls}>
				Lookahead
				<input name="lookahead" type="number" min="1" max="8" step="1" value="1" required class="{input} font-mono" style="color: var(--color-tron-text)" />
			</label>
			<label class="flex items-center gap-2 text-[length:var(--sp-list-field-label)]">
				<input type="checkbox" name="finalHome" checked />
				Final Home
			</label>
			<label class="flex items-center gap-2 text-[length:var(--sp-list-field-label)]">
				<input type="checkbox" name="chainGrab" checked={data.defaultChainGrab} />
				Chain Grab
			</label>
			<div class="flex items-end justify-end sm:col-span-2">
				<button type="submit" disabled={compiling || data.robots.length === 0}
					class="rounded border border-[var(--color-tron-cyan)] bg-[var(--color-tron-cyan)]/15 px-4 py-1.5 text-[length:var(--sp-list-button)] font-bold text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/25 disabled:opacity-40">
					{compiling ? 'Compiling…' : 'Compile'}
				</button>
			</div>
		</form>
	</section>
</div>

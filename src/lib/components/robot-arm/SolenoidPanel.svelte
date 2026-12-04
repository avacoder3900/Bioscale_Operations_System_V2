<script lang="ts">
	/**
	 * The cartridge trapdoor solenoids, on the Animate pages (2026-10-28).
	 *
	 * Shows each solenoid's pin state, whether the Pi's replay can fire steps
	 * (GET /gpio/status → replay_fire), and Test fire buttons. Test fire posts
	 * the page's `testFire` action (shared by every Animate page), so the arm
	 * never moves. One coil at a time is the Pi's rule: a second fire while
	 * one is on comes back as "already firing", never as both trapdoors open.
	 *
	 * `step` (the editor's selected fire step) shows one button for exactly
	 * that solenoid and pulse; without it, both solenoids with a pulse box.
	 * A conveyor step turns the card into the belt's (2026-11-05): its title,
	 * its GPIO 22 · Pin 15 chip, no solenoid pin status.
	 *
	 * Live pins (2026-11-24): the card re-reads the Pi every few seconds while
	 * it is shown and the tab is visible, and once more right after a Test
	 * Fire's pulse has ended, so a chip never stays orange from a read taken
	 * mid-pulse. It shows when the pins were read and, per solenoid, when it
	 * was last turned on and by what (the Pi's gpio_events.py), plus a ⚠ line
	 * for a pin high with nothing to explain it.
	 */
	import { deserialize } from '$app/forms';
	import { HideToggle } from '$lib/robot-arm/hide-toggle.svelte';
	import { onMount } from 'svelte';
	import { gpioSourceTitle } from '$lib/robot-arm/gpio-events';
	import { CONVEYOR_FIRE, DEFAULT_PULSE_MS, MAX_PULSE_MS, MIN_PULSE_MS, SOLENOIDS, solenoidLabel, type FireSpec, type FireTarget, type SolenoidStatus } from '$lib/robot-arm/animation';

	interface Props {
		status: SolenoidStatus | null;
		armReachable: boolean;
		/** The selected fire step: Test fire uses its solenoid and pulse. */
		step?: FireSpec | null;
	}
	let { status: initial, armReachable, step = null }: Props = $props();

	let status = $state<SolenoidStatus | null>(null);
	let pulseMs = $state(DEFAULT_PULSE_MS);
	let firing = $state<FireTarget | null>(null);
	let note = $state<{ ok: boolean; text: string } | null>(null);

	$effect(() => {
		status = initial;
	});

	async function action(name: string, fields: Record<string, string>) {
		const fd = new FormData();
		for (const [k, v] of Object.entries(fields)) fd.set(k, v);
		const res = await fetch(`?/${name}`, { method: 'POST', body: fd, headers: { 'x-sveltekit-action': 'true' } });
		return deserialize(await res.text());
	}

	let reading = false;
	async function refresh() {
		if (reading) return;
		reading = true;
		try {
			const r = await action('solenoids', {});
			if (r.type === 'success') status = ((r.data as { solenoids?: SolenoidStatus | null } | undefined)?.solenoids ?? null) as SolenoidStatus | null;
		} catch {
			/* keep the last status */
		} finally {
			reading = false;
		}
	}

	const POLL_MS = 3000;
	onMount(() => {
		if (armReachable && !initial) void refresh();
		const t = setInterval(() => {
			if (armReachable && !panel.hidden && !firing && document.visibilityState === 'visible') void refresh();
		}, POLL_MS);
		return () => clearInterval(t);
	});

	async function fire(solenoid: FireTarget, ms: number) {
		if (firing) return;
		firing = solenoid;
		note = null;
		// Once more after the pulse has ended (a belt pulse returns before it ends).
		setTimeout(() => void refresh(), ms + 400);
		try {
			const r = await action('testFire', { solenoid, pulseMs: String(ms) });
			const d = (r.type === 'success' || r.type === 'failure' ? r.data : null) as { success?: string; error?: string } | null;
			note = r.type === 'success' ? { ok: true, text: d?.success ?? 'Fired.' } : { ok: false, text: d?.error ?? 'Fire failed.' };
		} catch (e) {
			note = { ok: false, text: `Fire failed: ${e instanceof Error ? e.message : String(e)}` };
		} finally {
			firing = null;
			void refresh();
		}
	}

	const clampMs = (v: number) => Math.min(MAX_PULSE_MS, Math.max(MIN_PULSE_MS, Math.round(Number.isFinite(v) ? v : DEFAULT_PULSE_MS)));
	const pinOn = (pin: number) => status?.pins?.[String(pin)]?.state === 1;
	const clock = (iso: string | null | undefined) => {
		const d = iso ? new Date(iso) : null;
		return d && !isNaN(d.getTime()) ? d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
	};
	const day = (iso: string) => {
		const d = new Date(iso);
		return d.toDateString() === new Date().toDateString() ? clock(iso) : `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${clock(iso)}`;
	};
	/** "On Since 14:01:10  Replay Fire" / "Last On Nov 23 14:01:10  BIMS Pulse  100 ms". */
	function lastOnLine(pin: number): string | null {
		const p = status?.pins?.[String(pin)];
		const e = p?.lastOn;
		if (!e) return p?.last === undefined ? null : 'Never On';
		return [`${p?.state === 1 ? 'On Since' : 'Last On'} ${day(e.at)}`, gpioSourceTitle(e.source), e.ms != null ? `${e.ms} ms` : null, e.loop_id ? `Loop ${e.loop_id}` : null]
			.filter(Boolean)
			.join('  ');
	}
	const muted = 'color: var(--color-tron-text-secondary)';
	const blue = 'background: rgba(56,189,248,0.15); color: var(--color-tron-cyan); border: 1px solid var(--color-tron-cyan);';
	const input = 'rounded border bg-black/40 px-2 py-1';
	const inputStyle = 'border-color: var(--color-tron-border); color: var(--color-tron-text)';
	const panel = new HideToggle('robot-arm:solenoid-panel-hidden');
	const belt = $derived(step?.solenoid === 'conveyor');
</script>

<section class="rounded border p-3 sm:p-4" style="border-color: var(--color-tron-border); background: var(--color-tron-surface);">
	<div class="flex flex-wrap items-center justify-between gap-2">
		<h2 class="text-[length:var(--teach-solenoid-heading,14px)] font-semibold tracking-wide" style="color: var(--color-tron-text)">{belt ? CONVEYOR_FIRE.label : 'Trapdoor Solenoids'}</h2>
		<div class="flex flex-wrap items-center gap-1.5 text-[length:var(--teach-solenoid-pin-chip,11px)]">
			{#if belt}
				<span class="inline-flex items-center rounded border px-1.5 py-0.5 font-mono" style="border-color: var(--color-tron-border); color: var(--color-tron-text-secondary)">GPIO {CONVEYOR_FIRE.pin} · Pin 15</span>
			{:else}
			{#each SOLENOIDS as s (s.id)}
				<span class="inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono" style="border-color: var(--color-tron-border); color: {pinOn(s.pin) ? '#fbbf24' : 'var(--color-tron-text-secondary)'}" title="{s.label} on GPIO {s.pin}">
					<span class="inline-block h-1.5 w-1.5 rounded-full" style="background: {pinOn(s.pin) ? '#f59e0b' : 'var(--color-tron-border)'}"></span>
					{s.label} · GPIO {s.pin}
				</span>
			{/each}
			{/if}
			<button type="button" onclick={() => panel.toggle()} class="rounded border px-2 py-0.5 text-[length:var(--teach-solenoid-hide-button,12px)]" style="border-color: var(--color-tron-cyan); color: var(--color-tron-cyan)" aria-expanded={!panel.hidden}>{panel.hidden ? 'Show' : 'Hide'}</button>
		</div>
	</div>
	{#if !panel.hidden}

		<p class="mt-1 text-[length:var(--teach-solenoid-status-line,11px)]" style={muted}>
			{#if !armReachable}
				Arm Pi Unreachable
			{:else if !status}
				{belt ? 'No Replay Status' : 'No Solenoid Status'}
			{:else if belt}
				{status.replayFire ? 'Fire Steps Supported' : ''}
			{:else}
				{status.simulated ? 'Simulated: No GPIO' : 'Pins Live'}
				{status.replayFire ? ' · Fire Steps Supported' : ''}
			{/if}
		</p>
		{#if status && !belt}
			<div class="mt-1 space-y-0.5 font-mono text-[11px]" style={muted}>
				{#if status.readAt}<p>Read {clock(status.readAt)}</p>{/if}
				{#each SOLENOIDS as s (s.id)}
					{@const line = lastOnLine(s.pin)}
					{#if line}<p><span style="color: {pinOn(s.pin) ? '#fbbf24' : 'var(--color-tron-text)'}">{s.label}</span>  {line}</p>{/if}
				{/each}
			</div>
			{#each status.warnings ?? [] as w (w)}
				<p class="mt-1 text-[11px]" style="color: #fbbf24">{w}</p>
			{/each}
		{/if}
		{#if armReachable && status && !status.replayFire}
			<p class="mt-1 text-[length:var(--teach-solenoid-status-line,11px)]" style="color: #fbbf24">
				Pi replay cannot fire steps; move sets with fire steps will not play.
			</p>
		{/if}

		<div class="mt-3 flex flex-wrap items-end gap-2">
			{#if step}
				<button type="button" class="min-h-[38px] rounded px-4 text-[length:var(--teach-solenoid-fire-button,14px)] font-semibold disabled:cursor-not-allowed disabled:opacity-40" style={blue}
					disabled={!armReachable || !!firing || (!belt && !!status?.busy)} onclick={() => fire(step.solenoid, step.pulseMs)}
					title={belt ? "Run the belt for this step's pulse now. The arm does not move." : "Pulse this step's solenoid now. The arm does not move."}>
					{firing ? (belt ? 'Starting…' : 'Firing…') : `Test Fire ${solenoidLabel(step.solenoid)} · ${step.pulseMs} ms`}
				</button>
			{:else}
				<label class="text-[length:var(--teach-solenoid-pulse-label,11px)]" style={muted}>Pulse (ms)
					<span class="mt-1 flex items-center gap-2">
						<input type="number" min={MIN_PULSE_MS} max={MAX_PULSE_MS} step="10" value={pulseMs} onchange={(e) => (pulseMs = clampMs(Number(e.currentTarget.value)))} class="{input} text-[length:var(--teach-solenoid-pulse-box,14px)] w-28 font-mono" style={inputStyle} aria-label="Pulse length in ms" />
					</span>
				</label>
				{#each SOLENOIDS as s (s.id)}
					<button type="button" class="min-h-[38px] rounded px-4 text-[length:var(--teach-solenoid-fire-button,14px)] font-semibold disabled:cursor-not-allowed disabled:opacity-40" style={blue}
						disabled={!armReachable || !!firing || !!status?.busy} onclick={() => fire(s.id, pulseMs)}
						title="Pulse {s.label} (GPIO {s.pin}) now. The arm does not move.">
						{firing === s.id ? 'Firing…' : `Test Fire ${s.label}`}
					</button>
				{/each}
			{/if}
		</div>
		{#if note}<p class="mt-2 text-[length:var(--teach-solenoid-result,12px)]" style="color: {note.ok ? '#4ade80' : '#fca5a5'}">{note.text}</p>{/if}
	{/if}
</section>

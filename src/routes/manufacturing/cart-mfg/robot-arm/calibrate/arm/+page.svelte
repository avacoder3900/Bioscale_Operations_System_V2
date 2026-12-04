<script lang="ts">
	/**
	 * Arm home (camera) tab (ARM-05, AprilTags).
	 *
	 * Top to bottom in the order an operator needs it: is the arm home (and if
	 * not, send it back), where is everything right now, recalibrate, and the
	 * tag registry. See docs/prds/ARM-05-apriltag-vision.md.
	 */
	import { enhance } from '$app/forms';
	import VisionStage, { type StageTag } from '$lib/components/robot-arm/VisionStage.svelte';
	import VisionLiveTracker from '$lib/components/robot-arm/VisionLiveTracker.svelte';
	import CameraControlsPanel from '$lib/components/robot-arm/CameraControlsPanel.svelte';
	import DepthStreamPanel from '$lib/components/robot-arm/DepthStreamPanel.svelte';
	import VisionTagCalibrator from '$lib/components/robot-arm/VisionTagCalibrator.svelte';
	import VisionTagRegistry from '$lib/components/robot-arm/VisionTagRegistry.svelte';
	import { stepsToDeg, HOME_LOOP_MS, HOME_STEP_TOLERANCE, MAX_JOG_STEPS } from '$lib/robot-arm/home-calibration';
	import { ReturnHome, RETURN_HOME_CONFIRM, VISION_CAMERA_KEY } from '$lib/robot-arm/return-home.svelte';
	import type { CalibrationSummary, HomeCheckResult, TagSummary } from '$lib/server/robot-arm-vision';
	import type { CameraStatus } from '$lib/server/robot-arm-client';

	let { data, form } = $props();

	// Also read by the ARM CONNECTION card's Return to home, on every tab.
	const STORAGE_KEY = VISION_CAMERA_KEY;

	const cameras = $derived((data.cameras ?? []) as CameraStatus[]);
	const tags = $derived((data.tags ?? []) as TagSummary[]);
	const calibrations = $derived((data.calibrations ?? []) as CalibrationSummary[]);
	const history = $derived((data.history ?? []) as CalibrationSummary[]);

	// Cameras the Pi lists, plus any that only exist as a calibration (the Pi
	// may be down, or the camera renamed) so their calibration stays visible.
	const cameraNames = $derived([...new Set([...cameras.map((c) => c.name), ...calibrations.map((c) => c.cameraName)])]);

	let chosen = $state<string | null>(null);

	// Calibration History is hidden by default (2026-11-04); only an explicit Show is remembered as open.
	const HISTORYHIDDEN_KEY = 'robot-arm:calibration-history-hidden';
	let historyHidden = $state(true);
	$effect(() => {
		try {
			historyHidden = localStorage.getItem(HISTORYHIDDEN_KEY) !== '0';
		} catch {
			/* storage unavailable — default to hidden */
		}
	});
	function setHistoryHidden(value: boolean) {
		historyHidden = value;
		try {
			localStorage.setItem(HISTORYHIDDEN_KEY, value ? '1' : '0');
		} catch {
			/* ignore */
		}
	}
	// After mount, not at module top: the server render has no storage, and
	// reading it during hydration would make the two disagree.
	$effect(() => {
		try {
			chosen = localStorage.getItem(STORAGE_KEY);
		} catch {
			/* storage unavailable — fall back to the default below */
		}
	});
	const camera = $derived(
		chosen && cameraNames.includes(chosen) ? chosen : (calibrations[0]?.cameraName ?? cameraNames[0] ?? '')
	);
	function pickCamera(name: string) {
		chosen = name;
		try {
			localStorage.setItem(STORAGE_KEY, name);
		} catch {
			/* per-viewer convenience only */
		}
	}

	const calibration = $derived(calibrations.find((c) => c.cameraName === camera) ?? null);

	const armReachable = $derived(!!data.arm?.reachable);
	const busy = $derived(data.holder != null || !!data.active);
	const blocked = $derived(!armReachable || busy);
	const blockReason = $derived(
		!armReachable ? 'The arm is unreachable — see the status card.' : busy ? 'The arm is running something — stop it first.' : ''
	);

	// Return to home runs as a loop of attempts (each attempt is one server
	// request, inside Vercel's 30 s) — the ReturnHome driver, shared with the ARM
	// CONNECTION card so it can start from any tab; its latest result wins over
	// the form's until another home action is submitted.
	const rh = new ReturnHome();
	const loop = $derived(rh.loop);
	const tick = $derived(rh.now);
	const formResult = $derived(form && 'homeResult' in form ? (form.homeResult as HomeCheckResult) : null);
	const homeResult = $derived(rh.result ?? formResult);
	const shownResult = $derived(homeResult && homeResult.cameraName === camera ? homeResult : null);
	const flash = $derived(form as { success?: string; warning?: string; error?: string; warnings?: string[] } | null);

	// Which home action is in flight: a form one (check, calibrate…) or the loop.
	let formBusy = $state<string | null>(null);
	const homeBusy = $derived(formBusy ?? (rh.running ? 'return' : null));
	const homeEnhance = (kind: string) => () => {
		formBusy = kind;
		rh.reset();
		return async ({ update }: { update: (o?: { reset?: boolean }) => Promise<void> }) => {
			await update({ reset: false });
			formBusy = null;
		};
	};

	/**
	 * Return to home, repeated until the arm is home: the ReturnHome loop, with
	 * this tab's camera. See src/lib/robot-arm/return-home.svelte.ts for the
	 * sequence and when it stops.
	 */
	async function runReturnHome() {
		if (!confirm(RETURN_HOME_CONFIRM)) return;
		await rh.run(camera);
	}

	/** Stop returning: ends within one jog, then the loop closes the mouth. */
	const stopReturning = () => rh.stop(camera);

	const VERDICT: Record<string, { label: string; color: string }> = {
		home: { label: 'AT HOME', color: '#4ade80' },
		position_off: { label: 'ENCODERS OFF', color: '#f59e0b' },
		markers_off: { label: 'TAGS OFF', color: '#f59e0b' },
		position_off_and_markers_off: { label: 'NOT AT HOME', color: '#ef4444' },
		camera_moved: { label: 'CAMERA MOVED', color: '#ef4444' },
		unverified: { label: 'UNVERIFIED', color: 'var(--color-tron-text-secondary)' },
		frozen: { label: 'FROZEN — RETURN BY HAND', color: '#ef4444' }
	};
	const verdict = (v: string | null | undefined) => VERDICT[v ?? ''] ?? { label: '—', color: 'var(--color-tron-text-secondary)' };

	const referenceTags = $derived<StageTag[]>(
		(calibration?.tags ?? []).map((t) => ({ key: String(t.tagId), label: `${t.name} #${t.tagId}`, corners: t.corners, center: t.center, status: 'calibrated' }))
	);
	const resultTags = $derived<StageTag[]>(
		calibration && shownResult?.vision
			? shownResult.vision.markers.map((m) => {
					const c = calibration.tags.find((t) => t.tagId === m.tagId);
					return {
						key: String(m.tagId),
						label: `${m.name} #${m.tagId}`,
						corners: m.corners,
						center: m.center,
						refCorners: c?.corners ?? null,
						refCenter: c?.center ?? null,
						status: m.status
					};
				})
			: []
	);
	// Home as Return Home aims at it: the Home tab's saved value, else this calibration's own.
	const savedHome = $derived((data.savedHome ?? null) as number[] | null);
	const joints = $derived(
		savedHome
			? savedHome.map((v, i) => [String(i + 1), v] as [string, number])
			: calibration?.jointSteps
				? Object.entries(calibration.jointSteps).sort(([a], [b]) => Number(a) - Number(b))
				: []
	);
	/** This calibration was taken away from the saved Home: the camera check is skipped until it is redone at Home. */
	const calibrationStale = $derived(
		!!savedHome && !!calibration?.jointSteps && savedHome.some((v, i) => !(Math.abs(Number(calibration!.jointSteps![String(i + 1)]) - v) <= HOME_STEP_TOLERANCE))
	);
	/** Load each servo held at home (null when only /pose could be read). */
	const homeLoad = (sid: string) => calibration?.servos?.find((s) => String(s.sid) === sid)?.load ?? null;
	const strainedNow = (sid: string) => shownResult?.home.strained?.find((s) => String(s.sid) === sid) ?? null;

	function when(iso: string): string {
		return new Date(iso).toLocaleString();
	}
</script>

<div class="mx-auto max-w-7xl space-y-3">
	<div class="flex flex-wrap items-center justify-between gap-2">
		<h1 class="text-[length:var(--cal-arm-header-heading)] font-semibold" style="color: var(--color-tron-cyan)">Camera Check</h1>
		<label class="text-[length:var(--cal-arm-header-text)]" style="color: var(--color-tron-text-secondary)">
			Camera
			<select
				value={camera}
				onchange={(e) => pickCamera((e.currentTarget as HTMLSelectElement).value)}
				class="ml-1 rounded border bg-black/40 px-2 py-1 text-[length:var(--cal-arm-header-field)]"
				style="border-color: var(--color-tron-border); color: var(--color-tron-text)"
			>
				{#each cameraNames as n}<option value={n}>{n}{calibrations.some((c) => c.cameraName === n) ? '' : ' (Not Calibrated)'}</option>{/each}
				{#if !cameraNames.length}<option value="">No Camera</option>{/if}
			</select>
		</label>
	</div>

	{#if data.camerasError}<p class="text-[length:var(--cal-arm-header-text)]" style="color: #f59e0b">The Pi did not list its cameras: {data.camerasError}</p>{/if}
	{#if data.tagsError}<p class="text-[length:var(--cal-arm-header-message-small)] text-red-300">{data.tagsError}</p>{/if}
	{#if data.calibrationsError}<p class="text-[length:var(--cal-arm-header-message-small)] text-red-300">{data.calibrationsError}</p>{/if}

	{#if flash?.error}
		<div class="rounded border border-red-500/40 bg-red-900/10 p-3 text-[length:var(--cal-arm-header-message)] text-red-300">{flash.error}</div>
	{:else if flash?.warning}
		<div class="rounded border border-amber-500/40 bg-amber-900/10 p-3 text-[length:var(--cal-arm-header-message)] text-amber-300">{flash.warning}</div>
	{:else if flash?.success}
		<div class="rounded border border-green-500/40 bg-green-900/10 p-3 text-[length:var(--cal-arm-header-message)] text-green-300">{flash.success}</div>
	{/if}
	{#if flash?.warnings?.length}
		<ul class="list-disc space-y-0.5 rounded border border-amber-500/40 bg-amber-900/10 p-3 pl-6 text-[length:var(--cal-arm-header-message-small)] text-amber-300">
			{#each flash.warnings as w}<li>{w}</li>{/each}
		</ul>
	{/if}

	<!-- HOME CHECK — the recovery path, so it leads. -->
	<section class="rounded border p-3 sm:p-4" style="border-color: var(--color-tron-border); background: var(--color-tron-surface);">
		<div class="flex flex-wrap items-start justify-between gap-3">
			<div>
				<h2 class="text-[length:var(--cal-arm-home-check-heading)] font-semibold tracking-wide" style="color: var(--color-tron-text)">HOME CHECK</h2>
				{#if calibrationStale}
					<a href="/manufacturing/cart-mfg/robot-arm/calibrate/home" class="mt-1 inline-block rounded-full border border-red-500/50 px-2 py-0.5 text-[length:var(--cal-arm-home-check-text)] text-red-300">Needs New Calibration At Home</a>
				{/if}
				<p class="text-[length:var(--cal-arm-home-check-text)]" style="color: var(--color-tron-text-secondary)">
					{#if calibration}
						Calibrated {when(calibration.capturedAt)}{calibration.capturedBy?.username ? ` by ${calibration.capturedBy.username}` : ''}
						· {calibration.tags.length} tag(s) ({calibration.tags.filter((t) => t.role === 'fixed').length} fixed)
						· {calibration.tolerances.positionMm} mm{calibration.tolerances.angleDeg > 0 ? ` / ${calibration.tolerances.angleDeg}° spin` : ''}
						{#if calibration.intrinsicsSource === 'nominal'}· nominal intrinsics{/if}
						· {calibration.jointSteps ? 'encoder home stored' : 'no encoder home'}
						{#if calibration.note}· {calibration.note}{/if}
					{:else}
						No Calibration For This Camera
					{/if}
				</p>
			</div>
			{#if calibration?.lastCheck}
				{@const v = verdict(calibration.lastCheck.verdict)}
				<div class="text-right text-[length:var(--cal-arm-home-check-text)]" style="color: var(--color-tron-text-secondary)">
					Last {calibration.lastCheck.kind} {when(calibration.lastCheck.at)}{calibration.lastCheck.by?.username ? ` by ${calibration.lastCheck.by.username}` : ''}
					<div class="font-semibold" style="color: {v.color}">{v.label}</div>
				</div>
			{/if}
		</div>

		{#if calibration}
			<div class="mt-3 grid gap-4 md:grid-cols-2">
				<figure>
					<VisionStage src={calibration.thumbnailDataUrl} width={calibration.frameWidth} height={calibration.frameHeight} tags={referenceTags} alt="Calibration frame" />
					<figcaption class="mt-1 text-center text-[length:var(--cal-arm-home-check-text-small)]" style="color: var(--color-tron-text-secondary)">Calibration (Home)</figcaption>
				</figure>
				{#if shownResult}
					{@const v = verdict(shownResult.home.verdict)}
					<figure>
						<VisionStage src={shownResult.snapshotDataUrl} width={calibration.frameWidth} height={calibration.frameHeight} tags={resultTags} alt="Camera frame at the check" emptyText="No Camera Frame" />
						<figcaption class="mt-1 text-center text-[length:var(--cal-arm-home-check-text-small)] font-semibold" style="color: {v.color}">Now · {v.label}</figcaption>
					</figure>
				{:else}
					<div class="flex items-center justify-center rounded border border-dashed p-6 text-center text-[length:var(--cal-arm-home-check-text)]" style="border-color: var(--color-tron-border); color: var(--color-tron-text-secondary)">
						No Check Yet
					</div>
				{/if}
			</div>

			{#if joints.length}
				<div class="mt-3 flex flex-wrap gap-x-4 gap-y-1 font-mono text-[length:var(--cal-arm-home-check-value)]" style="color: var(--color-tron-text-secondary)">
					{#each joints as [sid, steps]}
						{@const res = shownResult?.residuals?.[sid]}
						{@const load = homeLoad(sid)}
						{@const strain = strainedNow(sid)}
						<span>J{sid} <span style="color: var(--color-tron-text)">{steps}</span>
							{#if res != null}<span style="color: {Math.abs(res) <= HOME_STEP_TOLERANCE ? '#4ade80' : '#f59e0b'}">({res > 0 ? '+' : ''}{res})</span>{/if}
							{#if load != null}<span title="load held at home">· load {load}</span>{/if}
							{#if strain}<span style="color: #ef4444">{strain.reason === 'hot' ? `hot ${strain.temperatureC}°C` : `load now ${strain.load}`}</span>{/if}
						</span>
					{/each}
				</div>
			{/if}
			{#if shownResult?.frozen}
				<div class="mt-3 rounded border border-red-500/60 bg-red-900/20 p-3 text-[length:var(--cal-arm-home-check-message)] text-red-200">
					<div class="font-semibold">FROZEN — Return The Arm To Home By Hand</div>
					<div class="mt-1 text-[length:var(--cal-arm-home-check-text)]">{shownResult.message}</div>
				</div>
			{/if}
			{#if loop}
				<p class="mt-2 text-[length:var(--cal-arm-home-check-text)]" style="color: {loop.error ? '#fca5a5' : 'var(--color-tron-text-secondary)'}">
					{#if loop.closing}
						Closing The Claw…
					{:else if loop.running}
						Returning home: attempt {loop.attempt} · {Math.round(((tick - loop.startedAt) / 1000))} s of {HOME_LOOP_MS / 1000} s{loop.stopping ? ' · stopping…' : ''}
					{:else if loop.error}
						{loop.error} (attempt {loop.attempt})
					{:else}
						Return to home finished after {loop.attempt} attempt(s): {loop.outcome}.
					{/if}
				</p>
				{#if !loop.running && !loop.frozen}
					<p class="mt-0.5 text-[length:var(--cal-arm-home-check-text)]" style="color: {loop.clawClosed ? '#4ade80' : '#fca5a5'}">
						{loop.clawClosed ? 'Claw closed.' : `Claw NOT confirmed closed${loop.clawError ? `: ${loop.clawError}` : '.'}`}
					</p>
				{/if}
			{/if}
			{#if shownResult?.moved?.length}
				<p class="mt-1 text-[length:var(--cal-arm-home-check-text)]" style="color: var(--color-tron-text-secondary)">Moved{shownResult.attempt ? ` (attempt ${shownResult.attempt})` : ''}: {shownResult.moved.map((m) => `J${m.sid} ${m.delta > 0 ? '+' : ''}${m.delta}`).join(', ')}</p>
			{/if}
			{#if shownResult?.warnings?.length}
				<ul class="mt-1 space-y-0.5 text-[length:var(--cal-arm-home-check-text)]" style="color: #f59e0b">{#each shownResult.warnings as w}<li>{w}</li>{/each}</ul>
			{/if}

			<div class="mt-3 flex flex-wrap items-center gap-2">
				{#if loop?.running}
					<button
						type="button"
						onclick={stopReturning}
						disabled={loop.stopping}
						class="min-h-[44px] rounded px-4 text-[length:var(--cal-arm-home-check-button)] font-semibold disabled:opacity-40"
						style="background: rgba(239,68,68,0.15); color: #fca5a5; border: 1px solid #ef4444;"
						title="Stops within one jog, then closes the mouth"
					>
						Stop Returning
					</button>
				{:else}
					<button
						type="button"
						onclick={runReturnHome}
						disabled={blocked || !(calibration.jointSteps || savedHome) || !!homeBusy}
						class="min-h-[44px] rounded px-4 text-[length:var(--cal-arm-home-check-button)] font-semibold disabled:cursor-not-allowed disabled:opacity-40"
						style="background: rgba(56,189,248,0.15); color: var(--color-tron-cyan); border: 1px solid var(--color-tron-cyan);"
						title={calibration.jointSteps || savedHome ? 'Open the mouth, servo 2 home, all joints home, close the claw; keeps going until done (Stop any time; max 90 s)' : 'This calibration has no encoder home'}
					>
						Return To Home
					</button>
				{/if}
				<form method="POST" action="?/checkHome" use:enhance={homeEnhance('check')}>
					<input type="hidden" name="camera" value={camera} />
					<button
						type="submit"
						disabled={!armReachable || !!homeBusy}
						class="min-h-[44px] rounded px-4 text-[length:var(--cal-arm-home-check-button)] font-semibold disabled:cursor-not-allowed disabled:opacity-40"
						style="background: rgba(56,189,248,0.15); color: var(--color-tron-cyan); border: 1px solid var(--color-tron-cyan);"
					>
						{homeBusy === 'check' ? 'Checking…' : 'Check Without Moving'}
					</button>
				</form>
				<form method="POST" action="?/retireCalibration" use:enhance onsubmit={(e) => { if (!confirm('Retire this calibration? Home check and Return to home stop working for this camera until you recalibrate.')) e.preventDefault(); }}>
					<input type="hidden" name="id" value={calibration._id} />
					<button type="submit" class="min-h-[44px] px-2 text-[length:var(--cal-arm-home-check-button-small)] underline" style="color: var(--color-tron-text-secondary)">Retire</button>
				</form>
				{#if blocked}<span class="text-[length:var(--cal-arm-home-check-text)]" style="color: #f59e0b">{blockReason}</span>{/if}
			</div>

			<details class="mt-3 text-[length:var(--cal-arm-home-check-text)]" style="color: var(--color-tron-text-secondary)">
				<summary class="cursor-pointer">
					Home Settings: Servo 1 Safe Range ±{Math.round(stepsToDeg(calibration.homing.baseRangeSteps))}° · Mouth Opens {calibration.homing.gripperOpenSteps} steps
				</summary>
				<form method="POST" action="?/updateHoming" use:enhance class="mt-2 flex flex-wrap items-end gap-3">
					<input type="hidden" name="id" value={calibration._id} />
					<label class="block">
						Servo 1 Range (±°)
						<input name="baseRangeDeg" type="number" min="1" max="180" step="1" required value={Math.round(stepsToDeg(calibration.homing.baseRangeSteps))} class="mt-1 block w-28 rounded border bg-black/40 px-2 py-1 text-[length:var(--cal-arm-home-check-field)]" style="border-color: var(--color-tron-border); color: var(--color-tron-text)" />
					</label>
					<label class="block">
						Mouth Opens (steps)
						<input name="gripperOpenSteps" type="number" min="0" max={MAX_JOG_STEPS} step="1" required value={calibration.homing.gripperOpenSteps} class="mt-1 block w-28 rounded border bg-black/40 px-2 py-1 text-[length:var(--cal-arm-home-check-field)]" style="border-color: var(--color-tron-border); color: var(--color-tron-text)" />
					</label>
					<button type="submit" class="min-h-[34px] rounded px-3 text-[length:var(--cal-arm-home-check-button-small)] font-semibold" style="color: #4ade80; border: 1px solid #4ade80;">Save Home Settings</button>
				</form>
			</details>
		{/if}
	</section>

	<VisionLiveTracker {camera} {calibration} suspended={!!loop?.running} />

	<CameraControlsPanel {camera} {armReachable} />

	<DepthStreamPanel {armReachable} />

	<VisionTagCalibrator {camera} {tags} {calibration} {blocked} {blockReason} />

	<VisionTagRegistry {tags} />

	{#if history.length}
		<section class="rounded border p-3 sm:p-4" style="border-color: var(--color-tron-border); background: var(--color-tron-surface);">
			<div class="flex items-center justify-between gap-2">
				<h2 class="text-[length:var(--cal-arm-calibration-history-heading)] font-semibold tracking-wide" style="color: var(--color-tron-text)">CALIBRATION HISTORY</h2>
				<button
					type="button"
					onclick={() => setHistoryHidden(!historyHidden)}
					class="min-h-[36px] rounded border px-3 text-[length:var(--cal-arm-calibration-history-button)]"
					style="border-color: var(--color-tron-cyan); color: var(--color-tron-cyan)"
					aria-expanded={!historyHidden}
				>
					{historyHidden ? 'Show' : 'Hide'}
				</button>
			</div>
			{#if !historyHidden}
			<ul class="mt-2 space-y-1 text-[length:var(--cal-arm-calibration-history-text)]" style="color: var(--color-tron-text-secondary)">
				{#each history as h (h._id)}
					<li>
						<span class="font-mono">{h.cameraName}</span> · {when(h.capturedAt)}{h.capturedBy?.username ? ` by ${h.capturedBy.username}` : ''}
						· {h.tags.length} tag(s)
						{#if h.supersededAt}· retired {when(h.supersededAt)}{/if}
						{#if h.note}· {h.note}{/if}
					</li>
				{/each}
			</ul>
			{/if}
		</section>
	{/if}
</div>

<script lang="ts">
	/**
	 * ARM-06 — move-set editor (redone 2026-10-22, PRD §13): the keyframe list
	 * (pose, how long the move into it takes, easing, hold) and, for the
	 * selected keyframe, the pose editor — sliders that drive the real arm
	 * live. Play, Stop and Save as a recording on the Pi.
	 *
	 * Fire steps (2026-10-28): a step can instead fire a cartridge trapdoor
	 * solenoid (A or B). It sits in the list like a pose, in blue; the arm
	 * holds where it is for the pulse plus the wait after it. The strip above
	 * the list shows where each fire lands in the animation.
	 */
	import { enhance } from '$app/forms';
	import type { SubmitFunction } from '@sveltejs/kit';
	import { invalidateAll } from '$app/navigation';
	import { onDestroy, onMount } from 'svelte';
	import PoseEditor from '$lib/components/robot-arm/PoseEditor.svelte';
	import PoseCameraCard from '$lib/components/robot-arm/PoseCameraCard.svelte';
	import VerifiedRunPanel from '$lib/components/robot-arm/VerifiedRunPanel.svelte';
	import SolenoidPanel from '$lib/components/robot-arm/SolenoidPanel.svelte';
	import StepStrip from '$lib/components/robot-arm/StepStrip.svelte';
	import PlayStatus from '$lib/components/robot-arm/PlayStatus.svelte';
	import { VerifiedRun } from '$lib/robot-arm/verified-run.svelte';
	import { loadChosenCamera, pickCamera, saveChosenCamera } from '$lib/robot-arm/arm-camera';
	import { verifyWanted, MAX_ANGLE_DEG, MAX_POSITION_MM, MAX_TOLERANCE_STEPS } from '$lib/robot-arm/verified-poses';
	import type { PoseCalibrationSummary, VerifiedRunSummary } from '$lib/server/robot-arm-verified';
	import type { CameraStatus } from '$lib/server/robot-arm-client';
	import {
		fireStepS,
		friendlyName,
		heatCheck,
		keyframePositions,
		newFireStep,
		pathStats,
		previewPath,
		solenoidLabel,
		solenoidPin,
		stepCountLabel,
		DEFAULT_RATE_HZ,
		EASINGS,
		MAX_HOLD_S,
		maxPulseMs,
		canScanAfter,
		DEFAULT_SCAN_DELAY_MS,
		MIN_SCAN_DELAY_MS,
		MAX_SCAN_DELAY_MS,
		MAX_TRANSITION_S,
		MIN_FIRE_WAIT_S,
		MIN_PULSE_MS,
		MIN_TRANSITION_S,
		FIRE_TARGETS,
		GAIN_KEYS,
		GAIN_LIMITS,
		JOINT_LABELS,
		stepGainsLabel,
		type GainKey,
		type FireTarget,
		type Keyframe,
		type ResolvedKeyframe,
		type SolenoidStatus
	} from '$lib/robot-arm/animation';
	import { Playback } from '$lib/robot-arm/playback.svelte';
	import type { MoveSetSummary, PoseSummary } from '$lib/server/robot-arm-animation';

	let { data, form } = $props();

	type ArmRead = { positions: number[]; temps: (number | null)[]; torqueOn: boolean | null };
	const moveSet = $derived(data.moveSet as MoveSetSummary);
	const poses = $derived((data.poses ?? []) as PoseSummary[]);
	const poseById = $derived(new Map(poses.map((p) => [p._id, p])));
	const activePoses = $derived(poses.filter((p) => !p.archived));
	const armNow = $derived((data.armNow ?? null) as ArmRead | null);
	const solenoids = $derived((data.solenoids ?? null) as SolenoidStatus | null);

	const flash = $derived(form as { success?: string; error?: string; createdPoseId?: string } | null);
	const armReachable = $derived(!!data.arm?.reachable);
	const heat = $derived(armNow ? heatCheck(armNow.temps) : null);

	function confirmArchive(e: SubmitEvent) {
		if (!confirm('Delete this move set? You can restore it from Teach for 30 days.')) {
			e.preventDefault();
			return;
		}
		const n = new Set(moveSet.keyframes.filter((k) => !k.fire).map((k) => k.poseId)).size;
		const poses = (e.currentTarget as HTMLFormElement).elements.namedItem('poses') as HTMLInputElement;
		poses.value = n && confirm(`Also delete its ${n} pose${n === 1 ? '' : 's'}? Poses another move set uses will stay.`) ? '1' : '0';
	}

	const playback = new Playback();
	playback.onend = () => void invalidateAll();
	onDestroy(() => playback.destroy());

	// ARM-09: pose camera references, per-step verification, the verified run.
	const poseCals = $derived((data.poseCalibrations ?? []) as PoseCalibrationSummary[]);
	const cameraNames = $derived([...new Set([...((data.cameras ?? []) as CameraStatus[]).map((c) => c.name), ...poseCals.map((c) => c.cameraName)])]);
	let chosenCamera = $state<string | null>(null);
	const camera = $derived(pickCamera(cameraNames, chosenCamera, poseCals.map((c) => c.cameraName)));
	function setCamera(n: string) {
		chosenCamera = n;
		saveChosenCamera(n);
	}
	const calFor = (poseId: string): PoseCalibrationSummary | null => poseCals.find((c) => c.poseId === poseId && c.cameraName === camera) ?? null;
	const hasRef = (poseId: string) => {
		const c = calFor(poseId);
		return !!c && !c.stale;
	};
	const homeSteps = $derived((data.homeSteps ?? {}) as Record<string, (number | null)[]>);
	const home = $derived(homeSteps[camera] ?? Object.values(homeSteps)[0] ?? null);
	const vr = new VerifiedRun();
	vr.onend = () => void invalidateAll();
	onDestroy(() => vr.destroy());
	onMount(() => {
		chosenCamera = loadChosenCamera();
		const r = data.verifiedRun as VerifiedRunSummary | null;
		if (r?.status === 'running') void vr.resume(r._id);
	});
	const verifyMode = (k: Keyframe): 'auto' | 'on' | 'off' => (k.verify === true ? 'on' : k.verify === false ? 'off' : 'auto');
	function setVerify(k: Keyframe, mode: string) {
		if (mode === 'on') k.verify = true;
		else if (mode === 'off') k.verify = false;
		else delete k.verify;
	}
	function setTol(k: Keyframe, key: 'positionMm' | 'angleDeg' | 'steps', raw: string) {
		const v = raw.trim() === '' ? null : Number(raw);
		const next = { ...(k.tolerances ?? {}) };
		if (v == null || !Number.isFinite(v)) delete next[key];
		else next[key] = key === 'steps' ? Math.round(v) : Math.round(v * 10) / 10;
		if (Object.keys(next).length) k.tolerances = next;
		else delete k.tolerances;
	}
	// Step PID (2026-11-19): this step's own P / D / I per servo; a blank box keeps the normal gain.
	const normalGains = $derived((data.normalGains ?? null) as ({ p: number | null; d: number | null; i: number | null } | null)[] | null);
	const gainOf = (k: Keyframe, servo: number, key: GainKey) => k.gains?.find((g) => g.servo === servo)?.[key] ?? '';
	function setGain(k: Keyframe, servo: number, key: GainKey, raw: string) {
		const list = (k.gains ?? []).map((g) => ({ ...g }));
		let g = list.find((x) => x.servo === servo);
		if (!g) {
			g = { servo };
			list.push(g);
		}
		const v = raw.trim() === '' ? null : Math.round(Number(raw));
		if (v == null || !Number.isFinite(v)) delete g[key];
		else g[key] = clamp(v, GAIN_LIMITS[key].min, GAIN_LIMITS[key].max);
		const kept = list.filter((x) => GAIN_KEYS.some((q) => x[q] != null)).sort((a, b) => a.servo - b.servo);
		if (kept.length) k.gains = kept;
		else delete k.gains;
	}
	function playVerified() {
		if (!camera) return;
		if (confirm(`Verified run: the arm will MOVE through "${friendlyName(moveSet.name)}" step by step, checking each verified pose with camera ${camera}. A failed check stops it. Is the path clear?`)) void vr.start('move_set', moveSet._id, camera);
	}

	const blocked = $derived(!armReachable || data.holder != null || !!data.active || playback.running || playback.busy || vr.active || vr.busy);
	const blockReason = $derived(!armReachable ? 'The arm is unreachable.' : playback.running || playback.busy ? 'The arm is playing.' : vr.active || vr.busy ? 'A verified run is in progress.' : data.active || data.holder ? 'The arm is running something.' : '');

	// Local copy of the keyframes; Save posts it as JSON.
	let name = $state('');
	let notes = $state('');
	let kfs = $state<Keyframe[]>([]);
	let saved = $state('');
	let selected = $state<number | null>(null);
	let addPoseId = $state('');
	$effect(() => {
		// Only when the SAVED move set changed: a reload after a pose save must not throw away unsaved keyframe edits.
		const key = JSON.stringify(moveSet.keyframes) + moveSet.name + (moveSet.notes ?? '');
		if (key === saved) return;
		name = moveSet.name;
		notes = moveSet.notes ?? '';
		kfs = moveSet.keyframes.map((k) => ({ ...k, ...(k.offsets ? { offsets: [...k.offsets] } : {}) }));
		saved = key;
		if (selected == null && kfs.length) selected = 0;
	});
	const dirty = $derived(JSON.stringify(kfs) + name + notes !== saved);
	// ARM-09: at least one step would be checked (its own flag, or a reference exists for the camera).
	const anyVerified = $derived(kfs.some((k) => !k.fire && verifyWanted(k.verify, hasRef(k.poseId))));
	// A move set with fire steps plays only on a Pi whose replay fires them (unknown status: let the server decide).
	const hasFires = $derived(kfs.some((k) => k.fire));
	const firesBlocked = $derived(hasFires && !!solenoids && !solenoids.replayFire);
	// Only fire steps: plays on the Pi's pins alone (fires.py), the arm does not move and may be unpowered.
	const firesOnly = $derived(kfs.length > 0 && kfs.every((k) => !!k.fire));
	// The first pose has no "move in": the play leads in to it from wherever the arm is.
	const firstPoseIndex = $derived(kfs.findIndex((k) => !k.fire));

	// "Save as new" in the editor while a keyframe is selected: that keyframe now uses the new pose.
	let lastCreated = '';
	$effect(() => {
		const id = flash?.createdPoseId;
		if (id && id !== lastCreated && selected != null && kfs[selected] && poseById.has(id)) {
			lastCreated = id;
			kfs[selected].poseId = id;
			delete kfs[selected].offsets;
		}
	});

	/**
	 * Duplicate Pose (2026-11-05): the server makes a new pose with the step's
	 * values and SAVES the move set with a new step for it right after the one
	 * clicked (same move-in, easing, hold). The form posts the page's current
	 * steps, so other unsaved edits are saved too; the reload then brings the
	 * saved steps back and the new step is selected.
	 */
	let duplicating = $state(false);
	const duplicateEnhance: SubmitFunction = () => {
		duplicating = true;
		return async ({ result, update }) => {
			await update({ reset: false });
			if (result.type === 'success' && typeof result.data?.duplicatedStep === 'number') selected = result.data.duplicatedStep;
			duplicating = false;
		};
	};

	const resolved = $derived.by((): ResolvedKeyframe[] => {
		const out: ResolvedKeyframe[] = [];
		for (const k of kfs) {
			if (k.fire) {
				out.push({ ...k, name: `Fire ${solenoidLabel(k.fire.solenoid)}`, positions: [] });
				continue;
			}
			const p = poseById.get(k.poseId);
			if (p) out.push({ ...k, name: p.name, positions: keyframePositions(p.positions, k.offsets) });
		}
		return out;
	});
	const render = $derived.by(() => {
		if (!resolved.length) return { path: null, error: null as string | null };
		try {
			return { path: previewPath(resolved, moveSet.rateHz || DEFAULT_RATE_HZ), error: null };
		} catch (e) {
			return { path: null, error: e instanceof Error ? e.message : String(e) };
		}
	});
	const stats = $derived(render.path ? pathStats(render.path) : null);
	const selPose = $derived(selected != null && kfs[selected] && !kfs[selected].fire ? (poseById.get(kfs[selected].poseId) ?? null) : null);
	const selFire = $derived(selected != null && kfs[selected]?.fire ? kfs[selected] : null);
	// The pose a fire step holds on: the nearest pose before it (none = where the arm is when it starts).
	function holdsOn(i: number): string {
		for (let j = i - 1; j >= 0; j--) {
			if (kfs[j].fire) continue;
			const p = poseById.get(kfs[j].poseId);
			return p ? `"${friendlyName(p.name)}"` : 'the pose before it';
		}
		return 'wherever the arm is when the play starts';
	}
	// The editor's path has no lead-in; the play's does. A Move To runs inside its step's block.
	const playheadS = $derived.by(() => {
		if (!playback.running) return null;
		if (goToStep != null && goToStep >= 0) {
			const w = stepWindow(goToStep);
			if (!w) return null;
			const u = playback.durationS > 0 ? Math.min(1, playback.elapsedS / playback.durationS) : 1;
			return w.from + u * (w.to - w.from);
		}
		return Math.max(0, playback.elapsedS - playback.leadInS);
	});

	function add() {
		if (!addPoseId) return;
		kfs = [...kfs, { poseId: addPoseId, holdS: 0.5, durationS: 1.5, easing: 'ease' }];
		selected = kfs.length - 1;
		addPoseId = '';
	}
	// A fire step goes right after the selected step (the pose it should fire at), else at the end.
	function addFire(s: FireTarget) {
		const at = selected != null ? selected + 1 : kfs.length;
		kfs = [...kfs.slice(0, at), newFireStep(s), ...kfs.slice(at)];
		selected = at;
	}
	function move(i: number, d: number) {
		const j = i + d;
		if (j < 0 || j >= kfs.length) return;
		const next = [...kfs];
		[next[i], next[j]] = [next[j], next[i]];
		kfs = next;
		selected = j;
	}
	function remove(i: number) {
		kfs = kfs.filter((_, k) => k !== i);
		selected = kfs.length ? Math.min(i, kfs.length - 1) : null;
	}
	/**
	 * Move To Pose plays a short path to ONE step, not the whole move set. The
	 * step bar then shows it inside that step's own move block (2026-11-05), so
	 * the playhead runs where the step sits on the bar instead of from 0.
	 */
	let goToStep = $state<number | null>(null);
	function goTo(p: PoseSummary) {
		if (!confirm(`The arm will MOVE to "${friendlyName(p.name)}". Is the path clear?`)) return;
		goToStep = selected != null && kfs[selected] && !kfs[selected].fire && kfs[selected].poseId === p._id ? selected : (kfs.findIndex((k) => !k.fire && k.poseId === p._id) ?? -1);
		void playback.play('goToPose', { id: p._id }, `Move to ${friendlyName(p.name)}`).then(() => {
			if (!playback.running) goToStep = null;
		});
	}
	/** The step's move block on the bar: from the end of the step before it to its arrival. */
	function stepWindow(index: number): { from: number; to: number } | null {
		const ms = render.path?.markers ?? [];
		const i = ms.findIndex((m) => m.index === index);
		if (i < 0) return null;
		const from = i > 0 ? ms[i - 1].t + ms[i - 1].holdS : 0;
		return { from, to: ms[i].t };
	}
	const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Number.isFinite(v) ? v : lo));
	const tenth = (v: number) => Math.round(v * 10) / 10;

	const input = 'rounded border bg-black/40 px-2 py-1 text-[length:var(--moveset-header-field)]';
	const inputStyle = 'border-color: var(--color-tron-border); color: var(--color-tron-text)';
	const btn = 'min-h-[38px] rounded px-4 text-[length:var(--moveset-header-button)] font-semibold disabled:cursor-not-allowed disabled:opacity-40';
	const cyan = 'background: rgba(56,189,248,0.15); color: var(--color-tron-cyan); border: 1px solid var(--color-tron-cyan);';
	const green = 'background: rgba(74,222,128,0.12); color: #4ade80; border: 1px solid #4ade80;';
	const red = 'background: rgba(239,68,68,0.15); color: #fca5a5; border: 1px solid #ef4444;';
	const card = 'rounded border p-3 sm:p-4';
	const cardStyle = 'border-color: var(--color-tron-border); background: var(--color-tron-surface);';
	const muted = 'color: var(--color-tron-text-secondary)';
</script>

<div class="mx-auto max-w-7xl space-y-4">
	<div class="flex flex-wrap items-end justify-between gap-3">
		<div>
			<a href="/manufacturing/cart-mfg/robot-arm/teach" class="text-[length:var(--moveset-header-text-large)] underline" style={muted}>← Teach</a>
			<h1 class="text-[length:var(--moveset-header-heading)] font-semibold" style="color: var(--color-tron-cyan)">{friendlyName(moveSet.name)}</h1>
		</div>
		<div class="flex flex-wrap items-center gap-2">
			{#if stats}<span class="text-[length:var(--moveset-header-text-large)]" style={muted}>{stats.durationS.toFixed(1)} s</span>{/if}
			{#if playback.running}
				<button type="button" class={btn} style={red} onclick={() => playback.stop()} disabled={playback.busy}>Stop</button>
			{:else}
				<button type="button" class={btn} style={cyan} disabled={blocked || dirty || !kfs.length || !!heat?.tooHot.length || firesBlocked}
					title={dirty ? 'Save first' : firesBlocked ? "The Pi's replay cannot fire steps yet" : 'From where the arm is, through every step'}
					onclick={() => { if (confirm(firesOnly ? `Fire the steps of "${friendlyName(moveSet.name)}"? The arm does not move; the solenoids and conveyor belt run. Are the trapdoors and the belt clear?` : `The arm will MOVE through "${friendlyName(moveSet.name)}" from where it is. Is the path clear?`)) { goToStep = null; playback.play('play', {}, friendlyName(moveSet.name)); } }}>▶ Play</button>
				<button type="button" class={btn} style={green} disabled={blocked || dirty || !kfs.length || !!heat?.tooHot.length || !camera || !anyVerified || firesBlocked}
					title={dirty ? 'Save first' : !camera ? 'No camera' : !anyVerified ? 'No step has a camera reference — capture one below' : `Step by step; each verified pose checked with ${camera}. A failed check stops the run.`}
					onclick={playVerified}>◎ Play Verified</button>
			{/if}
		</div>
	</div>

	{#if flash?.error}<div class="rounded border border-red-500/40 bg-red-900/10 p-3 text-[length:var(--moveset-header-message)] text-red-300">{flash.error}</div>
	{:else if flash?.success}<div class="rounded border border-green-500/40 bg-green-900/10 p-3 text-[length:var(--moveset-header-message)] text-green-300">{flash.success}</div>{/if}
	{#if render.error}<div class="rounded border border-red-500/40 bg-red-900/10 p-3 text-[length:var(--moveset-header-message)] text-red-300">{render.error}</div>{/if}
	<PlayStatus {playback} />
	<VerifiedRunPanel {vr} />
	{#if firesBlocked}
		<p class="text-[length:var(--moveset-header-text-large)]" style="color: #fbbf24">The Pi's replay cannot fire steps yet.</p>
	{/if}
	{#if render.path}
		<StepStrip path={render.path} selectedIndex={selected} {playheadS} onselect={(i) => (selected = i)} />
	{/if}

	<div class="grid gap-4 lg:grid-cols-[24rem_minmax(0,1fr)]">
		<!-- keyframes -->
		<form method="POST" action="?/save" use:enhance={() => async ({ update }) => { await update({ reset: false }); }} class="{card} space-y-3 self-start" style={cardStyle}>
			<input type="hidden" name="keyframes" value={JSON.stringify(kfs)} />
			<input type="hidden" name="notes" value={notes} />
			<label class="block text-[length:var(--moveset-header-text-large)]" style={muted}>Name<input name="name" bind:value={name} required maxlength="80" class="{input} mt-1 block w-full" style={inputStyle} /></label>

			<ol class="space-y-1">
				{#each kfs as k, i (i)}
					{@const p = poseById.get(k.poseId)}
					{#if k.fire}
						{@const f = k.fire}
						<!-- A fire step: blue, so it never reads as a pose. -->
						<li class="rounded border p-2" style="border-color: {selected === i ? '#38bdf8' : 'rgba(56,189,248,0.45)'}; background: {selected === i ? 'rgba(56,189,248,0.10)' : 'rgba(56,189,248,0.04)'}">
							<div class="flex items-center gap-2">
								<span class="w-5 font-mono text-[length:var(--moveset-header-value)]" style={muted}>{i + 1}</span>
								<button type="button" class="min-w-0 flex-1 truncate text-left text-[length:var(--moveset-header-button)] font-semibold" style="color: var(--color-tron-cyan)" onclick={() => (selected = i)}>Fire {solenoidLabel(f.solenoid)}</button>
								<button type="button" onclick={() => move(i, -1)} class="px-1 text-[length:var(--moveset-header-button-small)]" style="color: var(--color-tron-cyan)" title="Earlier">▲</button>
								<button type="button" onclick={() => move(i, 1)} class="px-1 text-[length:var(--moveset-header-button-small)]" style="color: var(--color-tron-cyan)" title="Later">▼</button>
								<button type="button" onclick={() => remove(i)} class="px-1 text-[length:var(--moveset-header-button-small)] text-red-300" title="Remove">✕</button>
							</div>
							{#if selected === i}
								<div class="mt-2 space-y-2 text-[length:var(--moveset-header-text)]" style={muted}>
									<label class="block">Target
										<select bind:value={f.solenoid} onchange={() => { f.pulseMs = Math.min(f.pulseMs, maxPulseMs(f.solenoid)); if (!canScanAfter(f.solenoid)) { delete f.scan; delete f.scanDelayMs; } }} class="{input} mt-1 w-full" style={inputStyle}>
											{#each FIRE_TARGETS as s (s.id)}<option value={s.id}>{s.label} · GPIO {s.pin}</option>{/each}
										</select>
									</label>
									<label class="block">Pulse (ms)
										<span class="mt-1 flex items-center gap-2">
											<input type="number" min={MIN_PULSE_MS} max={maxPulseMs(f.solenoid)} step="10" value={f.pulseMs} onchange={(e) => (f.pulseMs = Math.round(clamp(Number(e.currentTarget.value), MIN_PULSE_MS, maxPulseMs(f.solenoid))))} class="{input} w-28 font-mono" style={inputStyle} aria-label="Pulse length in ms" />
										</span>
									</label>
									<label class="block">Wait After (s)
										<span class="mt-1 flex items-center gap-2">
											<input type="number" min={MIN_FIRE_WAIT_S} max={MAX_HOLD_S} step="0.1" value={k.holdS} onchange={(e) => (k.holdS = tenth(clamp(Number(e.currentTarget.value), MIN_FIRE_WAIT_S, MAX_HOLD_S)))} class="{input} w-20 font-mono" style={inputStyle} aria-label="Wait after firing in seconds" />
										</span>
									</label>
									{#if canScanAfter(f.solenoid)}
										<label class="flex items-center gap-2">
											<input type="checkbox" checked={!!f.scan} onchange={(e) => { if (e.currentTarget.checked) { f.scan = true; f.scanDelayMs ??= DEFAULT_SCAN_DELAY_MS; } else { delete f.scan; delete f.scanDelayMs; } }} />
											<span>Scan Barcode After</span>
										</label>
										{#if f.scan}
											<label class="block">Scan Delay (ms)
												<span class="mt-1 flex items-center gap-2">
													<input type="number" min={MIN_SCAN_DELAY_MS} max={MAX_SCAN_DELAY_MS} step="10" value={f.scanDelayMs ?? DEFAULT_SCAN_DELAY_MS} onchange={(e) => (f.scanDelayMs = Math.round(clamp(Number(e.currentTarget.value), MIN_SCAN_DELAY_MS, MAX_SCAN_DELAY_MS)))} class="{input} w-28 font-mono" style={inputStyle} aria-label="Scan delay in ms" />
												</span>
											</label>
										{/if}
									{/if}
									<p>Step takes {fireStepS(k).toFixed(1)} s. The arm holds on {holdsOn(i)}.</p>
								</div>
							{:else}
								<div class="mt-0.5 pl-7 text-[length:var(--moveset-header-text)]" style={muted}>GPIO {solenoidPin(f.solenoid)} · {f.pulseMs} ms pulse · then wait {k.holdS} s{f.scan ? ` · Scan Barcode ${f.scanDelayMs ?? DEFAULT_SCAN_DELAY_MS} ms After` : ''}</div>
							{/if}
						</li>
					{:else}
					<li class="rounded border p-2" style="border-color: {selected === i ? 'var(--color-tron-cyan)' : 'var(--color-tron-border)'}; background: {selected === i ? 'rgba(56,189,248,0.06)' : 'transparent'}">
						<div class="flex items-center gap-2">
							<span class="w-5 font-mono text-[length:var(--moveset-header-value)]" style={muted}>{i + 1}</span>
							<button type="button" class="min-w-0 flex-1 truncate text-left text-[length:var(--moveset-header-button)]" style="color: {p ? 'var(--color-tron-text)' : '#fca5a5'}" onclick={() => (selected = i)} title={p?.name}>
								{p ? friendlyName(p.name) : 'Missing Pose'}{p?.archived ? ' (Archived)' : ''}
							</button>
							{#if verifyWanted(k.verify, hasRef(k.poseId))}
								<span class="text-[length:var(--moveset-header-text-small)]" style="color: {hasRef(k.poseId) ? '#4ade80' : '#ef4444'}" title={hasRef(k.poseId) ? `Checked with the camera in a verified run (${camera})` : calFor(k.poseId)?.stale ? 'Verification on, but the reference is stale — retake it' : 'Verification on, but this pose has no camera reference — capture one or set the check to off'}>◎</span>
							{/if}
							{#if p && !p.archived}
								<!-- Posts the hidden duplicatePoseForm (outside the move-set form); the copy is saved right after this step. -->
								<button type="submit" form="duplicatePoseForm" name="step" value={i} disabled={duplicating} class="inline-flex items-center px-1 disabled:opacity-40" style="color: var(--color-tron-cyan)" title="Duplicate Pose" aria-label="Duplicate Pose">
									<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
										<rect x="9" y="9" width="12" height="12" rx="2" />
										<path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1" />
									</svg>
								</button>
							{/if}
							<button type="button" onclick={() => move(i, -1)} class="px-1 text-[length:var(--moveset-header-button-small)]" style="color: var(--color-tron-cyan)" title="Earlier">▲</button>
							<button type="button" onclick={() => move(i, 1)} class="px-1 text-[length:var(--moveset-header-button-small)]" style="color: var(--color-tron-cyan)" title="Later">▼</button>
							<button type="button" onclick={() => remove(i)} class="px-1 text-[length:var(--moveset-header-button-small)] text-red-300" title="Remove">✕</button>
						</div>
						{#if p}
							<!-- The six absolute goals this step sends (servo 1..6). The timeline is this list of values, never a change from the step before. -->
							<div class="mt-0.5 pl-7 font-mono text-[length:var(--moveset-header-value-small)] tabular-nums" style={muted} title="Absolute encoder goals, servo 1 to 6 — edit them with the number boxes on the right">
								{keyframePositions(p.positions, k.offsets).join(' · ')}
							</div>
						{/if}
						{#if selected === i}
							{#if p}
								<!-- Rename this step's pose (its own form, outside the move-set form: see renamePoseForm). -->
								<div class="mt-2 flex items-end gap-2 text-[length:var(--moveset-header-text)]" style={muted}>
									<input type="hidden" name="id" value={p._id} form="renamePoseForm" />
									<input type="hidden" name="notes" value={p.notes ?? ''} form="renamePoseForm" />
									<label class="min-w-0 flex-1">Pose Name
										{#key p.name}<input name="name" required maxlength="80" value={p.name} form="renamePoseForm" class="{input} mt-1 w-full" style={inputStyle} />{/key}
									</label>
									<button type="submit" form="renamePoseForm" class="rounded px-3 py-1 text-[length:var(--moveset-header-button)] font-semibold" style={cyan} title="Renames the pose everywhere it is used">Rename</button>
								</div>
							{/if}
							<div class="mt-2 grid grid-cols-3 gap-2 text-[length:var(--moveset-header-text)]" style={muted}>
								<label>Move In (s)
									{#if i === firstPoseIndex}<span class="mt-1 block py-1">Start</span>
									{:else}<input type="number" step="0.1" min={MIN_TRANSITION_S} max={MAX_TRANSITION_S} value={k.durationS} oninput={(e) => (k.durationS = clamp(Number(e.currentTarget.value), MIN_TRANSITION_S, MAX_TRANSITION_S))} class="{input} mt-1 w-full" style={inputStyle} />{/if}
								</label>
								<label>Easing
									{#if i === firstPoseIndex}<span class="mt-1 block py-1">—</span>
									{:else}<select bind:value={k.easing} class="{input} mt-1 w-full" style={inputStyle} title={EASINGS.find((e) => e.id === k.easing)?.hint}>{#each EASINGS as e (e.id)}<option value={e.id}>{e.label}</option>{/each}</select>{/if}
								</label>
								<label>Hold (s)<input type="number" step="0.1" min="0" max={MAX_HOLD_S} value={k.holdS} oninput={(e) => (k.holdS = clamp(Number(e.currentTarget.value), 0, MAX_HOLD_S))} class="{input} mt-1 w-full" style={inputStyle} /></label>
							</div>
							<!-- ARM-09: this step's camera check and its own tolerances (blank = the pose reference's) -->
							<div class="mt-2 grid grid-cols-4 gap-2 text-[length:var(--moveset-header-text)]" style={muted}>
								<label>Camera Check
									<select value={verifyMode(k)} onchange={(e) => setVerify(k, e.currentTarget.value)} class="{input} mt-1 w-full" style={inputStyle} title="auto = checked when the pose has a reference for the camera">
										<option value="auto">Auto{calFor(k.poseId) ? ' (On)' : ' (Off)'}</option>
										<option value="on">On</option>
										<option value="off">Off</option>
									</select>
								</label>
								<label>mm<input type="number" step="0.1" min="0.1" max={MAX_POSITION_MM} value={k.tolerances?.positionMm ?? ''} placeholder={String(calFor(k.poseId)?.tolerances.positionMm ?? '')} oninput={(e) => setTol(k, 'positionMm', e.currentTarget.value)} class="{input} mt-1 w-full font-mono" style={inputStyle} /></label>
								<label>Spin °<input type="number" step="0.1" min="0" max={MAX_ANGLE_DEG} value={k.tolerances?.angleDeg ?? ''} placeholder={String(calFor(k.poseId)?.tolerances.angleDeg ?? '')} oninput={(e) => setTol(k, 'angleDeg', e.currentTarget.value)} class="{input} mt-1 w-full font-mono" style={inputStyle} /></label>
								<label>Steps<input type="number" step="1" min="1" max={MAX_TOLERANCE_STEPS} value={k.tolerances?.steps ?? ''} placeholder={String(calFor(k.poseId)?.tolerances.steps ?? '')} oninput={(e) => setTol(k, 'steps', e.currentTarget.value)} class="{input} mt-1 w-full font-mono" style={inputStyle} /></label>
							</div>
							<!-- Step PID (2026-11-19): this step's own gains, from the move into it to the end of its hold. Blank = the servo's normal gain (shown greyed). -->
							<div class="mt-2 text-[length:var(--moveset-header-text)]" style={muted}>
								<div class="mb-1">Step PID</div>
								<div class="grid grid-cols-4 gap-x-2 gap-y-1">
									<span></span>
									{#each GAIN_KEYS as g (g)}<span class="text-center">{g.toUpperCase()}</span>{/each}
									{#each JOINT_LABELS as joint, s (joint)}
										<span class="self-center truncate">{joint}</span>
										{#each GAIN_KEYS as g (g)}
											<input type="number" step="1" min={GAIN_LIMITS[g].min} max={GAIN_LIMITS[g].max} value={gainOf(k, s + 1, g)} placeholder={String(normalGains?.[s]?.[g] ?? '')} onchange={(e) => setGain(k, s + 1, g, e.currentTarget.value)} class="{input} w-full text-center font-mono" style={inputStyle} aria-label="{joint} {g.toUpperCase()}" />
										{/each}
									{/each}
								</div>
							</div>
							{#if k.offsets}
								<p class="mt-1 text-[length:var(--moveset-header-text)]" style="color: #fbbf24">
									Adjusted On Old Timeline
									<button type="button" class="underline" onclick={() => delete k.offsets}>Use The Pose As Is</button>
								</p>
							{/if}
						{:else}
							<div class="mt-0.5 pl-7 text-[length:var(--moveset-header-text)]" style={muted}>{i === firstPoseIndex ? 'Start' : `${k.durationS} s ${EASINGS.find((e) => e.id === k.easing)?.label.toLowerCase()}`}{k.holdS ? ` · hold ${k.holdS} s` : ''}{k.gains?.length ? ` · PID ${stepGainsLabel(k.gains)}` : ''}</div>
						{/if}
					</li>
					{/if}
				{/each}
			</ol>
			{#if !kfs.length}<p class="text-[length:var(--moveset-header-text-large)]" style={muted}>No Steps Yet</p>{/if}

			<div class="flex items-center gap-2">
				<select bind:value={addPoseId} class="{input} min-w-0 flex-1" style={inputStyle} aria-label="Add pose">
					<option value="">Add A Pose…</option>
					{#each activePoses as ap (ap._id)}<option value={ap._id}>{friendlyName(ap.name)}</option>{/each}
				</select>
				<button type="button" onclick={add} disabled={!addPoseId} class="rounded px-3 py-1 text-[length:var(--moveset-header-button)] font-semibold disabled:opacity-40" style={cyan}>Add</button>
			</div>
			<div class="flex flex-wrap items-center gap-2">
				<span class="text-[length:var(--moveset-header-text)]" style={muted}>Fire Step {selected != null && kfs[selected] ? `After Step ${selected + 1}` : 'At The End'}:</span>
				{#each FIRE_TARGETS as s (s.id)}
					<button type="button" onclick={() => addFire(s.id)} class="rounded px-3 py-1 text-[length:var(--moveset-header-button)] font-semibold" style={cyan} title="Add a step that fires {s.label} (GPIO {s.pin})">Fire {s.id === 'conveyor' ? s.label : s.id}</button>
				{/each}
			</div>
			<button type="submit" class="{btn} w-full" style={green} disabled={!dirty}>{dirty ? 'Save Move Set' : 'Saved'}</button>
		</form>

		<!-- The step list's Rename fields post here: a form cannot sit inside the move-set form. -->
		<form id="renamePoseForm" method="POST" action="?/renamePose" use:enhance={() => async ({ update }) => { await update({ reset: false }); }} class="hidden"></form>
		<form id="duplicatePoseForm" method="POST" action="?/duplicatePose" use:enhance={duplicateEnhance} class="hidden">
			<input type="hidden" name="keyframes" value={JSON.stringify(kfs)} />
			<input type="hidden" name="name" value={name} />
			<input type="hidden" name="notes" value={notes} />
		</form>

		<!-- pose editor for the selected keyframe (or, for a fire step, the solenoids) -->
		<div class="space-y-3">
			{#if selFire?.fire}
				<div class={card} style={cardStyle}>
					<h2 class="text-[length:var(--moveset-step-fire-heading)] font-semibold" style="color: var(--color-tron-cyan)">Step {selected! + 1}: Fire {solenoidLabel(selFire.fire.solenoid)}</h2>
				</div>
				<SolenoidPanel status={solenoids} {armReachable} step={selFire.fire} />
			{:else if selPose}
				{#key selPose._id}
					<PoseEditor pose={selPose} allPoses={poses} arm={armNow} {armReachable} {blocked} {blockReason} ongoto={goTo} {home} />
					<PoseCameraCard pose={selPose} {camera} cameras={cameraNames} oncamera={setCamera} calibration={calFor(selPose._id)} arm={armNow} {armReachable} {blocked} {blockReason} ongoto={goTo} />
				{/key}
			{:else}
				<div class={card} style={cardStyle}><p class="text-[length:var(--moveset-step-fire-text)]" style={muted}>No Step Selected</p></div>
			{/if}

			<details class="{card} text-[length:var(--moveset-step-fire-text)]" style={cardStyle}>
				<summary class="cursor-pointer text-[length:var(--moveset-step-fire-toggle)]" style={muted}>Save To Pi / Delete</summary>
				<div class="mt-3 flex flex-wrap items-end gap-2">
					<form method="POST" action="?/saveToPi" use:enhance class="flex flex-wrap items-end gap-2">
						<label class="block text-[length:var(--moveset-step-fire-text-small)]" style={muted}>Recording Name<input name="recordingName" required maxlength="100" value={friendlyName(moveSet.name)} class="{input} mt-1 block w-56" style={inputStyle} /></label>
						<button type="submit" class="rounded px-3 py-1.5 text-[length:var(--moveset-step-fire-button)] font-semibold disabled:opacity-40" style={cyan} disabled={dirty || !kfs.length}>Save To Pi</button>
					</form>
					<span class="grow"></span>
					<!-- Plain POST to Teach's action: the result (and any poses kept) shows on Teach. -->
					<form method="POST" action="/manufacturing/cart-mfg/robot-arm/teach?/archiveMoveSet" onsubmit={confirmArchive}>
						<input type="hidden" name="id" value={moveSet._id} /><input type="hidden" name="poses" value="0" />
						<button type="submit" class="rounded px-3 py-1.5 text-[length:var(--moveset-step-fire-button)] font-semibold" style={red} title="Restorable for 30 days from Teach">Delete Move Set</button>
					</form>
				</div>
			</details>
		</div>
	</div>
</div>

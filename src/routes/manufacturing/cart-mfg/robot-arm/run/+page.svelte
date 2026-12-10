<script lang="ts">
	import ArmLinkChip from '$lib/components/robot-arm/ArmLinkChip.svelte';
	/**
	 * Robot Arm — Wax fill (Experimental, Step Program): the robot bar, the Run card that starts a
	 * Step Program run compiled from Setup, the Step Program panel, then Setup and the animations.
	 */
	import { onMount, untrack } from 'svelte';
	import { enhance, deserialize } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import type { SubmitFunction } from '@sveltejs/kit';
	import { openRobotSession } from '$lib/opentrons/direct-client';
	import { restartServerOverBridge } from '$lib/opentrons/fill-bridge-jobs';
	import type { RobotHealth } from '$lib/server/opentrons/health';
	import type { CalibrationView } from '$lib/server/arm-wax-fill';
	// STEP-PROGRAM-1: the Step Program panel and its Setup options.
	import RunModeSection from '$lib/components/step-program/RunModeSection.svelte';
	import StepRunPanel from '$lib/components/step-program/StepRunPanel.svelte';
	import { FLOOR_PROBE_TIMEOUT_MS, floorUser, sendFloorControl } from '$lib/components/step-program/floor-path';
	import { newRecoverWatch, stepRecoverWatch, bimsQuiet, recoverLabel, type QuietReading } from '$lib/robot-arm/recover-watch';

	let { data, form } = $props();

	// The green success line: an X closes it, and it closes itself after 30 s.
	// A new action result shows it again.
	const SUCCESS_HIDE_MS = 30_000;
	let successHidden = $state(false);
	$effect(() => {
		if (!form?.success) return;
		successHidden = false;
		const t = setTimeout(() => (successHidden = true), SUCCESS_HIDE_MS);
		return () => clearTimeout(t);
	});

	// ── page state ───────────────────────────────────────────────────────
	// The Run card's robot menu (2026-11-05).
	let robotMenuOpen = $state(false);
	let switchingRobot = $state(false);
	let calibration = $state<CalibrationView | null>(data.calibration);
	$effect(() => {
		// A reload (invalidateAll after a save) refreshes it from the server.
		calibration = data.calibration;
	});

	let runs = $state(1);
	// Every run starts at Grab (Alejandro, 2026-12-07: Start At removed).
	// New Tip Rack: take the tip from A1 and reset the tip tracker.
	let newTipRack = $state(false);
	// Next Tip (2026-11-19): point the rack at its next fresh tip by hand; the next
	// run starts exactly there. Saved the moment a slot is picked (Alejandro, 2026-12-08: no Set Next Tip button).
	const TIP_WELLS = Array.from({ length: 96 }, (_, i) => `${'ABCDEFGH'[i % 8]}${Math.floor(i / 8) + 1}`);
	let nextTipPick = $state('');
	$effect(() => {
		nextTipPick = data.teach?.nextTipWell ?? 'A1';
	});
	async function saveNextTip() {
		if (nextTipPick === (data.teach?.nextTipWell ?? '')) return;
		busy = true;
		try {
			const r = await post('setNextTip', { well: nextTipPick });
			if (!r.ok) {
				nextTipPick = data.teach?.nextTipWell ?? 'A1';
				return;
			}
			await invalidateAll();
		} finally {
			busy = false;
		}
	}
	let busy = $state(false);
	let pageError = $state<string | null>(null);
	let changingAnimations = $state(false);

	const robotId = $derived(data.settings.robotId);
	// Robot Arm Sets (2026-12-10): the robot menu picks a Set; with no Set row it is the robot list as before.
	const bySet = $derived(data.sets.length > 0);
	const robotMenu = $derived(
		bySet
			? data.sets.map((s) => ({ value: s._id, name: s.name, on: s._id === data.setId }))
			: data.robots.map((r) => ({ value: r._id, name: r.name, on: r._id === robotId }))
	);
	const anim = $derived(data.settings);
	const animationOptions = $derived([
		...data.moveSets.map((m: { _id: string; name: string; keyframes: number }) => ({ value: `move_set:${m._id}`, label: `${m.name} (Move Set, ${m.keyframes} Poses)` })),
		...data.sequences.map((s: { _id: string; name: string; items: number }) => ({ value: `sequence:${s._id}`, label: `${s.name} (Sequence, ${s.items} Move Sets)` }))
	]);
	const animValue = (a: { kind: string; id: string } | null) => (a ? `${a.kind}:${a.id}` : '');

	async function post(name: string, fields: Record<string, string> = {}): Promise<{ ok: true; data: any } | { ok: false; error: string; status: number }> {
		const fd = new FormData();
		for (const [k, v] of Object.entries(fields)) fd.set(k, v);
		const res = await fetch(`?/${name}`, { method: 'POST', body: fd, headers: { 'x-sveltekit-action': 'true' } });
		const r = deserialize(await res.text());
		if (r.type === 'success') return { ok: true, data: r.data ?? {} };
		if (r.type === 'failure') return { ok: false, error: String((r.data as any)?.error ?? 'Failed'), status: r.status };
		if (r.type === 'error') return { ok: false, error: r.error?.message ?? 'Failed', status: r.status ?? 500 };
		return { ok: false, error: 'Unexpected response', status: 500 };
	}

	async function startStep() {
		if (busy || stepRunActive) return;
		busy = true;
		pageError = null;
		try {
			const r = await post('startStepRun', { runs: String(runs), tiprackRefilled: newTipRack ? 'true' : 'false' });
			if (!r.ok) {
				pageError = r.error;
				return;
			}
			newTipRack = false;
			await invalidateAll();
		} finally {
			busy = false;
		}
	}

	// â”€â”€ OT-2 controls (the Robots board's card for this one robot) â”€â”€â”€â”€â”€â”€â”€â”€
	// Health is the bridge heartbeat (ready / busy / hung / offline), polled
	// every 10 s from the same endpoint the board uses, so the dot stays fresh
	// without an invalidateAll in the middle of a run. Restart (robot server),
	// Reset (force back to idle), Home, Lights and Identify are the controls
	// the wax and reagent filling sides have; Play / Pause / Stop for the fill
	// itself are on the embedded run controller while a cart is being filled.
	let health = $state<RobotHealth | null>(data.health);
	$effect(() => {
		health = data.health;
	});
	let robotBusy = $state<'restart' | 'reset' | 'lights' | null>(null);
	let robotMsg = $state<{ text: string; level: 'info' | 'warn' | 'error' } | null>(null);
	let lightsOn = $state<boolean | null>(null);

	async function pollHealth() {
		if (!robotId) return;
		try {
			const res = await fetch('/api/opentrons-lab/robots/health', { credentials: 'same-origin' });
			if (!res.ok) return;
			const body = await res.json();
			const h = body?.health?.[robotId];
			if (h) health = h;
		} catch {
			/* transient — keep the last reading */
		}
	}

	async function readLights() {
		if (!robotId) return;
		try {
			const res = await fetch(`/api/opentrons-lab/robots/${robotId}/lights`, { credentials: 'same-origin' });
			if (res.ok) lightsOn = !!(await res.json())?.on;
		} catch {
			/* unknown until the next toggle */
		}
	}

	onMount(() => {
		void pollHealth();
		const t = setInterval(pollHealth, 10_000);
		return () => clearInterval(t);
	});

	// Recover shows only when something stops answering (2026-12-08): the arm Pi or the step runner quiet
	// for 15 s; it stays until everything has answered for 10 s. $lib/robot-arm/recover-watch.
	const QUIET_POLL_MS = 3000;
	let recoverWatch = $state(newRecoverWatch());
	let quietNow = $state(Date.now());
	const recoverShown = $derived(recoverWatch.shown || robotBusy === 'reset' || robotBusy === 'restart');
	const bimsSilent = $derived(bimsQuiet(recoverWatch, quietNow));
	// The step runner cannot reach the lab Mac's floor helper (2026-12-09): Experimental runs then go through the cloud.
	// Setup saves each change the moment it is made (Alejandro, 2026-12-09; was the Save Setup button).
	// One save at a time; a change made during a save is sent once it ends. The whole form is sent, so the last save holds every value.
	let setupForm = $state<HTMLFormElement | null>(null);
	// The saved Wax Lot stays on the menu when it is no longer listed (emptied), so another Setup change does not clear it.
	const waxLotListed = $derived(data.waxLots.some((l) => l.barcode === data.settings.waxSourceLot));
	// Fill (2026-12-10): the choice shows its own fields at once; the saved values take over after each save.
	let fillPick = $state<'wax' | 'reagent' | null>(null);
	let researchPick = $state<boolean | null>(null);
	const fillKind = $derived(fillPick ?? data.settings.fillKind);
	const isResearch = $derived(researchPick ?? data.settings.isResearch);
	// The Fill Lot step (the reagent wizard's, 2026-12-10): the pick shows at once; the saved choice takes over after each save.
	const NON_CALIBRATED = 'non-calibrated';
	const NON_CALIBRATED_LABEL = 'Non-calibrated reagent lot chemicals';
	type ReagentLotOption = { _id: string; lotNumber: string; name?: string; components?: { role: string; catalogName?: string; manufacturerLotId?: string }[] };
	type FillLotOption = { _id: string; fillLotNumber: string; name?: string; reagentLotId: string; reagentLotSource?: string; runIds?: string[] };
	let lotPick = $state<string | null>(null);
	const selectedReagentLotId = $derived(lotPick ?? data.reagentLotChoice);
	const reagentLotList = $derived(data.reagentLots as ReagentLotOption[]);
	const savedLotUnlisted = $derived(!!data.reagentLotChoice && data.reagentLotChoice !== NON_CALIBRATED && !reagentLotList.some((l) => l._id === data.reagentLotChoice));
	const selectedLot = $derived(reagentLotList.find((l) => l._id === selectedReagentLotId) ?? null);
	const isNonCalibratedLot = (f: FillLotOption) => !f.reagentLotId && f.reagentLotSource === NON_CALIBRATED;
	/** Today's fill lot this deck will join, or null when this deck opens it. */
	const joining = $derived(
		!selectedReagentLotId ? null : (data.fillLots as FillLotOption[]).find((f) => (selectedReagentLotId === NON_CALIBRATED ? isNonCalibratedLot(f) : f.reagentLotId === selectedReagentLotId)) ?? null
	);
	const decksSoFar = $derived(joining?.runIds?.length ?? 0);
	const isDefaultLot = $derived(!!selectedReagentLotId && selectedReagentLotId === data.defaultReagentLotId);
	const describeLot = (lot: ReagentLotOption) =>
		['qd630', 'qd480', 'beads']
			.map((r) => { const c = lot.components?.find((x) => x.role === r); return c ? `${r}: ${c.catalogName ?? '?'}${c.manufacturerLotId ? ` (${c.manufacturerLotId})` : ''}` : `${r}: –`; })
			.join(' · ');
	// The Batch Note (the wizard's Save Note): stored with Setup, written on the carts the arm's reagent runs fill.
	// The note saved today, read once: a Setup save reloading the page does not overwrite what is being typed.
	let noteBody = $state(untrack(() => data.batchNote ?? ''));
	let noteSaving = $state(false);
	let noteError = $state('');
	let noteSavedAt = $state<Date | null>(null);
	let noteSavedCount = $state(0);
	async function saveNote() {
		if (!noteBody.trim() || noteSaving) return;
		noteSaving = true;
		noteError = '';
		try {
			const r = await post('saveBatchNote', { noteBody: noteBody.trim() });
			if (!r.ok) {
				noteError = r.error ?? 'Failed to save note';
			} else {
				noteSavedAt = new Date();
				noteSavedCount = Number(r.data?.cartridgeCount ?? 0);
			}
		} catch (e) {
			noteError = e instanceof Error ? e.message : 'Failed to save note';
		} finally {
			noteSaving = false;
		}
	}
	let setupSaving = $state(false);
	let setupSaved = $state(false);
	let setupError = $state<string | null>(null);
	let setupAgain = false;
	function saveSetupNow() {
		const f = setupForm;
		if (!f) return;
		if (!f.checkValidity()) {
			f.reportValidity();
			return;
		}
		if (setupSaving) {
			setupAgain = true;
			return;
		}
		f.requestSubmit();
	}
	const setupEnhance: SubmitFunction = () => {
		setupSaving = true;
		setupSaved = false;
		setupError = null;
		return async ({ result }) => {
			setupSaving = false;
			if (result.type === 'success') {
				setupSaved = true;
				await invalidateAll();
				if (!setupAgain) {
					fillPick = null;
					researchPick = null;
					lotPick = null;
				}
			} else if (result.type === 'failure') setupError = String((result.data as { error?: string } | undefined)?.error ?? 'Not Saved');
			else if (result.type === 'error') setupError = result.error?.message ?? 'Not Saved';
			if (setupAgain) {
				setupAgain = false;
				saveSetupNow();
			}
		};
	};

	const macHelperOff = $derived(!bimsSilent && recoverWatch.last?.runner?.macHelper === false);
	onMount(() => {
		let stopped = false;
		let reading = false;
		const read = async () => {
			if (stopped || reading || !robotId) return;
			reading = true;
			let r: QuietReading | null = null;
			try {
				const res = await fetch(`/api/robot-arm/quiet?robot=${encodeURIComponent(robotId)}`, { cache: 'no-store', credentials: 'same-origin' });
				if (res.ok) r = (await res.json()) as QuietReading;
			} catch {
				r = null;
			} finally {
				reading = false;
			}
			if (stopped) return;
			quietNow = Date.now();
			recoverWatch = stepRecoverWatch(recoverWatch, r, quietNow);
		};
		void read();
		const t = setInterval(read, QUIET_POLL_MS);
		return () => {
			stopped = true;
			clearInterval(t);
		};
	});
	$effect(() => {
		void robotId;
		recoverWatch = newRecoverWatch();
	});
	$effect(() => {
		if (robotId) void readLights();
		else lightsOn = null;
	});

	function say(text: string, level: 'info' | 'warn' | 'error' = 'info') {
		robotMsg = { text, level };
	}

	function healthDot(status?: string | null): string {
		switch (status) {
			case 'ready': return 'bg-green-400';
			case 'busy': return 'bg-amber-400';
			case 'hung': return 'bg-red-500 animate-pulse';
			case 'offline': return 'bg-gray-500';
			default: return 'bg-gray-600';
		}
	}
	function healthText(status?: string | null): string {
		switch (status) {
			case 'ready': return 'text-green-300';
			case 'busy': return 'text-amber-300';
			case 'hung': return 'text-red-300';
			case 'offline': return 'text-gray-400';
			default: return 'text-[var(--color-tron-text-secondary)]';
		}
	}

	/** Restart the OT-2 robot server (clears a hung engine, ~90 s); the Recover step that needs it. */
	async function restartServerNow(): Promise<string> {
		if (!robotId) return 'No robot chosen.';
		// Tailnet line: the restart is a daemon job over /bridge (BIMS audits it first). Otherwise the queue POST.
		const session = await openRobotSession(robotId);
		try {
			const bridge = session.bridge();
			if (bridge) {
				const r = await restartServerOverBridge(bridge, robotId);
				return r.ok ? r.message : r.error;
			}
		} finally {
			session.close();
		}
		const res = await fetch(`/api/opentrons-lab/robots/${robotId}/restart-server`, { method: 'POST', credentials: 'same-origin' });
		const body = await res.json().catch(() => ({}));
		return res.ok ? (body.message ?? 'Restart sent.') : (body.message ?? body.error ?? 'Restart failed.');
	}

	/**
	 * Recover — the Robots board's one button (2026-11-03): the arm's play is
	 * stopped if it is moving, the OT-2 force-reset aborts the wax run and clears the robot's own run and
	 * any stale maintenance run, then the robot server is restarted only when
	 * it needs it (the engine is hung, or force-reset could not reach it).
	 * Carts are left as they are. (Shift-click to force a restart removed 2026-12-08: Recover only shows when
	 * something is quiet, and a quiet robot is restarted anyway.)
	 *
	 * During a Step Program run (spec §14.19) the step run is failed in BIMS
	 * first (recoverStepRun: the runner stops with no motion, no Safe Stop),
	 * then the same steps follow. With no step run nothing here changes.
	 */
	async function recover() {
		if (!robotId || robotBusy) return;
		const stepRun = stepRunActive;
		const name = data.robotName ?? 'this robot';
		const willRestart = health?.status === 'hung';
		const lines = [
			`Recover ${name}?`,
			'',
			stepRun
				? 'This ENDS the Step Program run (marked failed, no Safe Stop: the robot stops where it is), ABORTS its wax run and clears the robot’s run state. Carts are left as-is.'
				: 'This STOPS the arm if it is moving, ABORTS any active wax/reagent run on this robot and clears its run state. Carts are left as-is.',
			willRestart
				? 'The robot server will also be restarted (it boots for 2–3 min).'
				: 'If the robot server turns out to be hung or unreachable, it will also be restarted (2–3 min boot).'
		];
		if (!confirm(lines.join('\n'))) return;
		robotBusy = 'reset';
		robotMsg = null;
		const notes: string[] = [];
		let reachable = true;
		const forceReset = async () => {
			try {
				const res = await fetch(`/api/opentrons-lab/robots/${robotId}/force-reset`, { method: 'POST', credentials: 'same-origin' });
				const body = await res.json().catch(() => ({}));
				notes.push(res.ok ? (body.message ?? 'Reset to idle.') : (body.message ?? body.error ?? 'Reset failed.'));
				if (body?.robotReachable === false) reachable = false;
			} catch {
				notes.push('Reset request failed — check the bridge.');
			}
		};
		try {
			if (stepRun) {
				// The step run ends in BIMS first, so its runner is told to stop with no motion. The force-reset
				// then comes BEFORE recoverArm stops the arm: with its maintenance run gone, a runner that has not
				// heard the end yet can never start a Safe Stop when the halted play misses its arrival.
				// On the lab iMac the floor helper tells the runner too, over the cables (it answers only for its runner's run).
				const activeId = data.stepProgram?.activeRun?._id;
				const by = floorUser(data);
				const local = activeId && by ? await sendFloorControl(fetch, activeId, 'abort', by, FLOOR_PROBE_TIMEOUT_MS) : null;
				const sr = await post('recoverStepRun');
				notes.push(sr.ok ? (sr.data.stepRun ? 'Step Program Run Ended.' : 'No Step Program Run Active.') : local?.result === 'sent' ? 'Step Program Run Ended.' : `Step Program Run Not Ended: ${sr.error}`);
				await forceReset();
			}
			const r = await post('recoverArm');
			if (!r.ok) notes.push(`Run reset failed: ${r.error}`);
			if (!stepRun) await forceReset();
			if (willRestart || !reachable) {
				if (health?.status === 'offline') {
					notes.push('Bridge is offline, so the robot server can’t be restarted from here — check the robot’s power and network.');
				} else {
					robotBusy = 'restart';
					try {
						notes.push(await restartServerNow());
					} catch {
						notes.push('Restart request failed — check the bridge.');
					}
				}
			}
			await invalidateAll();
		} finally {
			say(notes.join(' '), 'warn');
			robotBusy = null;
			setTimeout(pollHealth, 3000);
		}
	}

	async function toggleLights() {
		if (!robotId || robotBusy) return;
		robotBusy = 'lights';
		try {
			const res = await fetch(`/api/opentrons-lab/robots/${robotId}/lights`, {
				method: 'POST',
				credentials: 'same-origin',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ on: !lightsOn })
			});
			if (res.ok) lightsOn = !lightsOn;
			else say('Could not switch the rail lights.', 'error');
		} catch {
			say('Could not reach the robot for the lights.', 'error');
		} finally {
			robotBusy = null;
		}
	}

	const ctl = 'rounded border px-2.5 py-1 text-[length:var(--run-small-button)] font-medium transition-colors disabled:opacity-50';

	// The calibration for this robot's wax fill (scan position, tip-neutral cart
	// location, dispense depth, stage geometry) is taught on its own tab, the arm
	// line's Stage calibration studio; this page only shows what is taught.
	const STAGE_CALIBRATION_HREF = '/manufacturing/cart-mfg/robot-arm/calibrate/stage';

	const fmt = (p: { x: number; y: number; z: number } | null) => (p ? `x ${p.x.toFixed(2)} · y ${p.y.toFixed(2)} · z ${p.z.toFixed(2)}` : 'Not Taught');
	const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : '');
	// ── Step Program (STEP-PROGRAM-1 §10) ─────────────────────────────────
	// The Run card always starts a Step Program run; its panel shows the run.
	const stepRunActive = $derived(!!data.stepProgram?.activeRun);

	// ── Text sizes, one set per section of the Run tab (2026-11-24) ──────────────
	// Each entry is a CSS variable --<section>-<name> used by that text only.
	// Change a size here. The comment after each lists every piece of text it sizes;
	// ‹name› is a value the page fills in. The tab bar uses TEXT_SIZES in +layout.svelte.
	const RUN_TEXT = {
		page: {
			title: '18px', // Wax Fill
			message: '16px', // ‹error›, ‹success›, ‹pageError›
			'section-toggle': '16px' // Setup & Calibration
		},
		run: {
			'robot-bar': '16px', // ‹robotId› / No OT-2 Chosen, • ‹name›, No Health Data
			'small-button': '16px', // Stage Calibration, Lights / Lights On / Lights Off, Restarting… / Recovering… / Recover
			message: '13px', // ‹text›, ‹error›
			heading: '16px', // Run
			'main-button': '16px', // Starting… / Start A Run Of ‹runs› Loop‹runs›
			'field-label': '16px', // Runs, New Tip Rack, Next Tip
			'field-value': '16px' // the number box,
			//   A1 … H12 (Next Tip), the text box
		},
		setup: {
			heading: '16px', // Setup
			'channels-heading': '16px', // Channels To Fill
			'channel-letter': '20px', // A, B, C
			option: '14px' // Accept Any Barcode, Record Nothing, Skip Tip Calibration Error, Saving / Saved / Not Saved
		},
		anim: {
			heading: '16px', // Animations
			'change-button': '16px', // Change Animations
			'row-label': '16px', // Grab, Withdraw, Fail
			name: '16px', // — Not Chosen —
			kind: '12px', // (Sequence)
			note: '12px', // Last Changed ‹animationsChangedAt› by ‹animationsChangedBy›.
			form: '16px', // Grab, — Pick —, ‹move set / sequence names›, Withdraw, Fail
			'form-button': '16px' // Cancel, Save Animations
		},
		stagecal: {
			heading: '16px', // Stage Calibration, ‹robotName›
			button: '16px', // Open Stage Calibration
			'item-name': '12px', // Scan Position, Cart Location
			value: '12px', // x ‹x› · y ‹y› · z ‹z› / Not Taught
			warning: '12px' // Taught without a probed tip. Teach again.
		},
		history: {
			button: '16px' // Open History
		},
		runmode: {
			'field-label': '14px', // Cart Check, Snapshot Max Age (min)
			'field-value': '14px' // Live / Pre-fetched, the number box
		},
		step: {
			heading: '16px', // Run
			badge: '12px', // Queued / Preflight / Running / Paused / Stopping / Completed / Stopped / Failed
			'main-button': '16px', // Pause, Resume, Stop
			message: '14px', // ‹error›
			status: '16px', // ‹fluid› · ‹carts› Carts · ‹robot› · ‹startedBy› ‹startedAt›
			tile: '16px', // OT-2, Arm, ‹label›
			detail: '13px', // ‹stepId›, Pause Sent / Resume Sent / Stop Sent, Arm Link, BIMS Link, Last Event, Events, Wax Run, ‹pollError›
			table: '14px' // Cart, Barcode, Decision, Outcome, ‹barcode›, Fill / Skip, Filled / Skipped
		}
	};
	const runTextStyle = Object.entries(RUN_TEXT)
		.flatMap(([section, sizes]) => Object.entries(sizes).map(([name, size]) => `--${section}-${name}: ${size}`))
		.join('; ');
</script>

{#snippet recoverButton()}
	<!-- Recover (2026-12-08): shown only when the arm Pi or the step runner stops answering; names what went quiet. -->
	<button type="button" onclick={() => void recover()} disabled={!robotId || robotBusy !== null}
		title={stepRunActive ? 'Ends The Step Program Run' : 'Aborts any stale run and forces this robot back to idle; restarts the robot server if it is hung or unreachable'}
		class="rounded border border-red-500/60 bg-red-900/30 px-4 py-2 text-[length:var(--run-main-button)] font-bold text-red-200 hover:bg-red-900/50 disabled:opacity-40">
		{robotBusy === 'restart' ? 'Restarting…' : robotBusy === 'reset' ? 'Recovering…' : recoverLabel(recoverWatch, quietNow)}
	</button>
{/snippet}

<div class="space-y-3" style={runTextStyle}>
	<h2 class="text-[length:var(--page-title)] font-semibold" style="color: var(--color-tron-cyan)">Wax Fill</h2>

	{#if form?.error}<div class="rounded border border-red-500/40 bg-red-900/20 p-2 text-[length:var(--page-message)] text-red-300">{form.error}</div>{/if}
	{#if form?.success && !successHidden}<div class="flex items-start justify-between gap-2 rounded border border-green-500/30 bg-green-900/15 p-2 text-[length:var(--page-message)] text-green-300"><span>{form.success}</span><button type="button" onclick={() => (successHidden = true)} class="shrink-0 px-1 leading-none text-green-300 hover:text-green-100" aria-label="Close" title="Close">×</button></div>{/if}
	{#if pageError}<div class="rounded border border-red-500/40 bg-red-900/20 p-2 text-[length:var(--page-message)] text-red-300">{pageError}</div>{/if}

	<!-- ── Run ───────────────────────────────────────────────────────── -->
	<section class="rounded-lg border border-[var(--color-tron-cyan)]/30 bg-[var(--color-tron-surface)]/40 p-4 space-y-3">
		<!-- The OT-2's card from the Robots board: health, Restart, Reset — plus Lights. -->
		<div class="rounded border px-3 py-2 text-[length:var(--run-robot-bar)] {health?.status === 'hung' ? 'border-red-500/50 bg-red-900/10' : 'border-[var(--color-tron-border)] bg-black/30'}" aria-label="Robot controls">
			<div class="flex flex-wrap items-center justify-between gap-2">
				<div class="flex min-w-0 items-center gap-2">
					<span class="h-2.5 w-2.5 shrink-0 rounded-full {healthDot(health?.status)}" title={health ? `${health.label}: ${health.detail}` : 'No health data'}></span>
					<!-- Robot menu (2026-11-05): the OT-2 the arm feeds, switchable here. -->
					<div class="relative" onfocusout={(e) => { if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node | null)) robotMenuOpen = false; }}>
						<button type="button" onclick={() => (robotMenuOpen = !robotMenuOpen)} disabled={switchingRobot}
							title={bySet ? 'Switch Set' : 'Switch Robot'} aria-haspopup="menu" aria-expanded={robotMenuOpen}
							class="flex items-center gap-1 rounded border border-transparent px-1 py-0.5 font-semibold hover:border-[var(--color-tron-border)] disabled:opacity-100 disabled:hover:border-transparent"
							style="color: var(--color-tron-text)">
							<span class="truncate">{robotId ? (data.robotName ?? robotId) : 'No OT-2 Chosen'}</span>
							<svg class="h-3 w-3 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" style="color: var(--color-tron-text-secondary)"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7" /></svg>
						</button>
						{#if robotMenuOpen}
							<form method="POST" action={bySet ? '?/switchSet' : '?/switchRobot'} role="menu" use:enhance={() => { switchingRobot = true; return async ({ result, update }) => { switchingRobot = false; robotMenuOpen = false; if (result.type === 'failure') say(String((result.data as any)?.error ?? 'Switch failed.'), 'error'); else if (result.type === 'success') { await update(); health = data.health ?? null; say(`Robot: ${data.robotName ?? robotId}.`); } else await update(); }; }}
								class="absolute left-0 top-full z-20 mt-1 min-w-40 rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-primary)] p-1 shadow-lg">
								{#each robotMenu as r (r.value)}
									<button type="submit" name={bySet ? 'setId' : 'robotId'} value={r.value} role="menuitem" disabled={switchingRobot}
										class="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-[length:var(--run-robot-bar)] hover:bg-[var(--color-tron-bg-tertiary)] {r.on ? 'text-[var(--color-tron-cyan)]' : ''}"
										style={r.on ? '' : 'color: var(--color-tron-text)'}>
										<span class="w-3 shrink-0">{r.on ? '•' : ''}</span>
										<span class="truncate">{r.name}</span>
									</button>
								{/each}
							</form>
						{/if}
					</div>
					<!-- The arm Pi's cable link to this OT-2 (2026-11-06). -->
					<ArmLinkChip link={data.link} />
					{#if macHelperOff}
						<span class="shrink-0 rounded border border-yellow-500/60 bg-yellow-900/20 px-2 py-0.5 font-semibold text-yellow-200">⚠ Mac Helper Off</span>
					{/if}
					{#if robotId}
						<span class="truncate {healthText(health?.status)}" title={health?.detail ?? ''}>
							{health?.label ?? 'No Health Data'}
						</span>
					{/if}
				</div>
				<div class="flex flex-wrap items-center gap-1">
					<a href={STAGE_CALIBRATION_HREF}
						title="This robot's wax-fill calibration: scan position, tip-neutral cart location, dispense depth, stage geometry (its own tab)"
						class="{ctl} border-[var(--color-tron-cyan)]/60 bg-[var(--color-tron-cyan)]/10 text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/20">
						Stage Calibration
					</a>
					<button type="button" onclick={toggleLights} disabled={!robotId || robotBusy !== null} title="Toggle the rail lights"
						class="{ctl} {lightsOn ? 'border-[var(--color-tron-cyan)]/60 bg-[var(--color-tron-cyan)]/10 text-[var(--color-tron-cyan)]' : 'border-[var(--color-tron-border)] text-[var(--color-tron-text-secondary)] hover:border-[var(--color-tron-cyan)] hover:text-[var(--color-tron-text)]'}">
						{lightsOn === null ? 'Lights' : lightsOn ? 'Lights On' : 'Lights Off'}
					</button>
					{#if bimsSilent}
						<span class="{ctl} border-red-500/60 bg-red-900/20 text-red-200">BIMS Not Answering</span>
					{:else if recoverShown && !stepRunActive}
						{@render recoverButton()}
					{/if}
				</div>
			</div>
			{#if robotMsg}
				<p class="mt-1.5 text-[length:var(--run-message)] {robotMsg.level === 'error' ? 'text-red-300' : robotMsg.level === 'warn' ? 'text-amber-300' : ''}" style={robotMsg.level === 'info' ? 'color: var(--color-tron-text-secondary)' : ''}>{robotMsg.text}</p>
			{/if}
		</div>

		<!-- STEP-PROGRAM-1: the Run controls start a step run; the panel shows it. -->
		{#if !stepRunActive}
			<div class="flex flex-wrap items-center justify-between gap-3">
				<h3 class="text-[length:var(--run-heading)] font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">Run</h3>
				<form class="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-8 gap-y-3 pl-6" onsubmit={(e) => { e.preventDefault(); void startStep(); }}>
					<label class="flex items-center gap-3 text-[length:var(--run-field-label)]" style="color: var(--color-tron-text-secondary)">
						Runs
						<input type="number" min="1" max="24" bind:value={runs}
							class="w-20 rounded border border-[var(--color-tron-border)] bg-black/30 px-2 py-1.5 font-mono text-[length:var(--run-field-value)]" style="color: var(--color-tron-text)" />
					</label>
					<label class="flex items-center gap-3 text-[length:var(--run-field-label)]" style="color: var(--color-tron-text-secondary)">
						<input type="checkbox" autocomplete="off" bind:checked={newTipRack} class="rounded border-[var(--color-tron-border)] bg-black/40" />
						New Tip Rack
					</label>
					<label class="flex items-center gap-3 text-[length:var(--run-field-label)]" style="color: var(--color-tron-text-secondary)">
						Next Tip
						{#if newTipRack}
							<span class="font-mono" style="color: var(--color-tron-text)">A1</span>
						{:else}
							<select bind:value={nextTipPick} onchange={(e) => { nextTipPick = e.currentTarget.value; void saveNextTip(); }} disabled={busy} class="rounded border border-[var(--color-tron-border)] bg-black/30 px-2 py-1.5 font-mono text-[length:var(--run-field-value)] disabled:opacity-40" style="color: var(--color-tron-text)">
								{#each TIP_WELLS as w (w)}<option value={w}>{w}</option>{/each}
							</select>
						{/if}
					</label>
					<button type="submit" disabled={busy}
						class="rounded-lg bg-green-600 px-5 py-2 text-[length:var(--run-main-button)] font-semibold text-white hover:bg-green-500 disabled:opacity-40">
						{busy ? 'Starting…' : `Start A Run Of ${runs} Loop${runs === 1 ? '' : 's'}`}
					</button>
				</form>
			</div>
		{/if}
		<StepRunPanel panel={data.stepProgram} {robotId} liveRunId={recoverWatch.last?.runner?.runId ?? null} recover={recoverShown && !bimsSilent ? recoverButton : undefined} />
	</section>

	<!-- Setup, animations and the stage calibration summary. -->
	<details class="rounded-lg border border-[var(--color-tron-border)] p-3" open>
	<summary class="cursor-pointer text-[length:var(--page-section-toggle)] font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">
		Setup &amp; Calibration
	</summary>
	<div class="mt-3 grid grid-cols-1 gap-4 lg:grid-cols-2">
		<!-- ── Setup ─────────────────────────────────────────────────── -->
		<section class="rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] p-4">
			<div class="flex items-center justify-between gap-3">
				<h3 class="text-[length:var(--setup-heading)] font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">{fillKind === 'reagent' ? 'Reagent Fill' : 'Wax Fill'}</h3>
				{#if setupError}<span class="text-[length:var(--setup-option)] font-semibold text-red-300">Not Saved: {setupError}</span>
				{:else if setupSaving}<span class="text-[length:var(--setup-option)]" style="color: var(--color-tron-text-secondary)">Saving</span>
				{:else if setupSaved}<span class="text-[length:var(--setup-option)] text-green-300">Saved</span>{/if}
			</div>
			<form method="POST" action="?/saveSetup" bind:this={setupForm} use:enhance={setupEnhance} onchange={saveSetupNow} onsubmit={(e) => { if (!setupForm?.checkValidity()) e.preventDefault(); }}
				class="mt-3 space-y-3 text-[length:var(--setup-option)]">
				<!-- Fill (2026-12-10): Wax or Reagent. Fields left off the form keep their saved values. -->
				<label class="block">
					<span style="color: var(--color-tron-text-secondary)">Fill</span>
					<select name="fillKind" value={fillKind} onchange={(e) => (fillPick = e.currentTarget.value === 'reagent' ? 'reagent' : 'wax')}
						class="mt-1 w-full rounded border border-[var(--color-tron-border)] bg-black/30 px-2 py-1.5" style="color: var(--color-tron-text)">
						<option value="wax">Wax</option>
						<option value="reagent">Reagent</option>
					</select>
				</label>
				{#if fillKind === 'reagent'}
				<!-- The reagent wizard's lists ($lib/server/manufacturing/reagent-choices). -->
				<input type="hidden" name="reagentFields" value="1" />
				<label class="flex items-center gap-2" style="color: var(--color-tron-text-secondary)">
					<input type="checkbox" name="isResearch" checked={isResearch} onchange={(e) => (researchPick = e.currentTarget.checked)} />
					<span class="text-[length:var(--setup-option)]">Research Run</span>
				</label>
				{#if !isResearch}
				<label class="block">
					<span style="color: var(--color-tron-text-secondary)">Assay</span>
					<select name="assayTypeId" class="mt-1 w-full rounded border border-[var(--color-tron-border)] bg-black/30 px-2 py-1.5" style="color: var(--color-tron-text)">
						<option value="" disabled selected={!data.settings.assayTypeId}>Select An Assay</option>
						{#each data.reagentAssays as a (a.id)}
							<option value={a.id} selected={a.id === data.settings.assayTypeId}>{a.label}</option>
						{/each}
					</select>
				</label>
				{/if}
				<!-- The Fill Lot step: the reagent wizard's (ReagentPreparation.svelte), its words. Picking saves Setup, which opens or joins today's fill lot. -->
				<div class="space-y-3">
					<h4 class="text-lg font-semibold text-[var(--color-tron-text)]">Fill Lot</h4>
					<p class="text-sm text-[var(--color-tron-text-secondary)]">
						Optional. A fill lot is one reagent lot filled on one day: pick the reagent lot and this deck joins today's fill lot for it (the first deck of the day opens it). Filling before a calibrated reagent lot exists? Pick "{NON_CALIBRATED_LABEL}" — the reagent lot can be set later in the research app.
					</p>
					<label for="fill-reagent-lot" class="text-xs font-medium text-[var(--color-tron-cyan)]">Reagent lot (optional — opt in)</label>
					<select id="fill-reagent-lot" name="reagentLotId" onchange={(e) => (lotPick = e.currentTarget.value)}
						class="min-h-[44px] w-full rounded border border-[var(--color-tron-cyan)]/30 bg-[var(--color-tron-bg)] px-3 py-2 text-sm text-[var(--color-tron-text)] focus:border-[var(--color-tron-cyan)] focus:outline-none disabled:opacity-50">
						<option value="" selected={!selectedReagentLotId}>No fill lot (default)</option>
						<option value={NON_CALIBRATED} selected={selectedReagentLotId === NON_CALIBRATED}>{NON_CALIBRATED_LABEL} (no reagent lot yet)</option>
						{#each reagentLotList as lot (lot._id)}
							<option value={lot._id} selected={lot._id === selectedReagentLotId}>{lot.lotNumber}{lot.name ? ` · ${lot.name}` : ''}{lot._id === data.defaultReagentLotId ? " · (today's last deck)" : ''}</option>
						{/each}
						{#if savedLotUnlisted}<option value={data.reagentLotChoice} selected={data.reagentLotChoice === selectedReagentLotId}>{data.settings.reagentLotNumber ?? data.reagentLotChoice}</option>{/if}
					</select>
					{#if data.reagentLots.length === 0}
						<p class="text-xs text-[var(--color-tron-text-secondary)]">No active reagent lots. Pick "{NON_CALIBRATED_LABEL}", or create one in the research app (Reagent Lots) first.</p>
					{/if}
					{#if selectedReagentLotId}
						<div class="rounded-lg border border-[var(--color-tron-cyan)]/30 bg-[var(--color-tron-cyan)]/10 p-4">
							<p class="text-xs text-[var(--color-tron-text-secondary)]">Fill lot{isDefaultLot ? ' · same as the last deck today' : ''}</p>
							{#if joining}
								<p class="font-mono text-lg font-bold text-[var(--color-tron-cyan)]">{joining.fillLotNumber}{joining.name ? ` · ${joining.name}` : ''} · deck {decksSoFar + 1}</p>
								<p class="text-xs text-[var(--color-tron-text-secondary)]">today's fill lot for this reagent lot · {decksSoFar} deck{decksSoFar === 1 ? '' : 's'} finished so far</p>
							{:else}
								<p class="text-lg font-bold text-[var(--color-tron-cyan)]">New fill lot for today · deck 1</p>
								<p class="text-xs text-[var(--color-tron-text-secondary)]">the first deck of this reagent lot today opens its fill lot; later decks today join it</p>
							{/if}
							{#if selectedReagentLotId === NON_CALIBRATED}
								<p class="text-xs text-[var(--color-tron-yellow)]">non-calibrated reagents — no reagent lot yet</p>
							{:else if selectedLot}
								<p class="text-xs text-[var(--color-tron-text-secondary)]">reagent lot <span class="font-mono">{selectedLot.lotNumber}</span> · {describeLot(selectedLot)}</p>
							{/if}
						</div>
					{:else}
						<div class="rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] p-4">
							<p class="text-xs text-[var(--color-tron-text-secondary)]">Fill lot</p>
							<p class="text-lg font-bold text-[var(--color-tron-text)]">None</p>
							<p class="text-xs text-[var(--color-tron-text-secondary)]">Cartridges are filled without a fill lot or reagent lot. Pick a reagent lot above only if this run belongs to a curve set.</p>
						</div>
					{/if}
					<!-- The Batch Note (the wizard's): saved on its own button, not with Setup, so its box is kept off the Setup form's change event. -->
					<div class="rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] p-4">
						<div class="mb-2 flex items-center justify-between">
							<label for="batch-note" class="text-xs font-medium text-[var(--color-tron-text-secondary)]">Batch Note (optional)</label>
						</div>
						<textarea
							id="batch-note"
							bind:value={noteBody}
							onchange={(e) => e.stopPropagation()}
							rows="3"
							disabled={noteSaving}
							placeholder="Anything the operator wants attached to every cartridge in this batch..."
							class="w-full rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg)] px-3 py-2 text-sm text-[var(--color-tron-text)] placeholder-[var(--color-tron-text-secondary)]/50 focus:border-[var(--color-tron-cyan)] focus:outline-none disabled:opacity-50"
						></textarea>
						<div class="mt-2 flex items-center justify-between gap-3">
							<div class="text-xs">
								{#if noteError}
									<span class="text-red-400">{noteError}</span>
								{:else if noteSaving}
									<span class="text-[var(--color-tron-cyan)] animate-pulse">Saving...</span>
								{:else if noteSavedAt}
									<span class="text-green-400">Saved to {noteSavedCount} cartridge{noteSavedCount === 1 ? '' : 's'} at {noteSavedAt.toLocaleTimeString()}</span>
								{:else}
									<span class="text-[var(--color-tron-text-secondary)]/60">Save anytime — re-saving overwrites the previous note.</span>
								{/if}
							</div>
							<button
								type="button"
								onclick={saveNote}
								disabled={!noteBody.trim() || noteSaving}
								class="min-h-[36px] rounded border border-[var(--color-tron-cyan)]/50 bg-[var(--color-tron-cyan)]/20 px-4 py-1.5 text-xs font-semibold text-[var(--color-tron-cyan)] transition-all hover:bg-[var(--color-tron-cyan)]/30 disabled:cursor-not-allowed disabled:opacity-40"
							>
								{noteSaving ? 'Saving...' : 'Save Note'}
							</button>
						</div>
					</div>
				</div>
				{:else}
				<!-- Wax Lot (2026-12-10): the wax wizard's lot menu; the run's wax run and filled carts record it. -->
				<label class="block">
					<span style="color: var(--color-tron-text-secondary)">Wax Lot</span>
					<select name="waxSourceLot" class="mt-1 w-full rounded border border-[var(--color-tron-border)] bg-black/30 px-2 py-1.5" style="color: var(--color-tron-text)">
						<option value="" disabled selected={!data.settings.waxSourceLot}>Select A Wax Lot</option>
						{#if data.settings.waxSourceLot && !waxLotListed}<option value={data.settings.waxSourceLot} selected>{data.settings.waxSourceLot}</option>{/if}
						{#each data.waxLots as lot (lot.barcode)}
							<option value={lot.barcode} selected={lot.barcode === data.settings.waxSourceLot}>{lot.label} — {lot.remainingVolumeUl.toLocaleString()} µL</option>
						{/each}
					</select>
				</label>
				{/if}
				<fieldset class="rounded border border-[var(--color-tron-border)] p-2">
					<legend class="px-1 text-[length:var(--setup-channels-heading)]" style="color: var(--color-tron-text-secondary)">Channels To Fill</legend>
					<div class="flex flex-wrap gap-4">
						<label class="flex items-center gap-2" style="color: var(--color-tron-text)"><input type="checkbox" name="channelA" checked={data.settings.channels.a} /> <span class="text-[length:var(--setup-channel-letter)]">A</span></label>
						<label class="flex items-center gap-2" style="color: var(--color-tron-text)"><input type="checkbox" name="channelB" checked={data.settings.channels.b} /> <span class="text-[length:var(--setup-channel-letter)]">B</span></label>
						<label class="flex items-center gap-2" style="color: var(--color-tron-text)"><input type="checkbox" name="channelC" checked={data.settings.channels.c} /> <span class="text-[length:var(--setup-channel-letter)]">C</span></label>
					</div>
				</fieldset>
				<!-- STEP-PROGRAM-1: the Step Program options; they save with the rest of Setup, on each change. -->
				<RunModeSection panel={data.stepProgram} robotId={data.settings.robotId} />
				<label class="flex items-start gap-2" style="color: var(--color-tron-text-secondary)"
					title="The scan only asks whether a barcode is there: any barcode passes (unknown cart, bucket label, any status), nothing is looked up, no cart is put on the wax run or recorded as wax-filled. Only a read of nothing takes the fail route. Wax is still dispensed.">
					<input type="checkbox" name="scanPresenceOnly" checked={data.settings.scanPresenceOnly} class="mt-0.5" />
					<span class="text-[length:var(--setup-option)]">Accept Any Barcode, Record Nothing</span>
				</label>
				<label class="flex items-start gap-2" style="color: var(--color-tron-text-secondary)"
					title="The tip probe makes its usual moves, but the calibrator's switches are stood in for: they click where the last real calibration found them and the run fills with that calibration. A run with no real tip never stops at No Tip Detected.">
					<input type="checkbox" name="skipTipCalError" checked={data.settings.skipTipCalError} class="mt-0.5" />
					<span class="text-[length:var(--setup-option)]">Skip Tip Calibration Error</span>
				</label>
			</form>
		</section>

		<!-- Right column: the animations the run plays, with the stage calibration it runs on directly under them -->
		<div class="min-w-0 space-y-3">
		<!-- ── Animations ────────────────────────────────────────────── -->
		<section class="rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] p-3">
			<div class="flex items-center justify-between">
				<h3 class="text-[length:var(--anim-heading)] font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">Animations</h3>
				{#if !changingAnimations}
					<button type="button" onclick={() => (changingAnimations = true)}
						class="rounded border border-[var(--color-tron-cyan)] bg-[var(--color-tron-cyan)]/15 px-4 py-1.5 text-[length:var(--anim-change-button)] font-bold text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/25 disabled:opacity-40">
						Change Animations
					</button>
				{/if}
			</div>
			{#if changingAnimations}
				<form method="POST" action="?/saveAnimations" use:enhance={() => async ({ update }) => { changingAnimations = false; await update(); }} class="mt-3 space-y-3 text-[length:var(--anim-form)]">
					<label class="block">
						<span style="color: var(--color-tron-text-secondary)">Grab</span>
						<select name="grab" required class="mt-1 w-full rounded border border-[var(--color-tron-border)] bg-black/30 px-2 py-1.5" style="color: var(--color-tron-text)">
							<option value="">— Pick —</option>
							{#each animationOptions as o (o.value)}<option value={o.value} selected={o.value === animValue(anim.grabAnimation)}>{o.label}</option>{/each}
						</select>
					</label>
					<label class="block">
						<span style="color: var(--color-tron-text-secondary)">Withdraw</span>
						<select name="withdraw" required class="mt-1 w-full rounded border border-[var(--color-tron-border)] bg-black/30 px-2 py-1.5" style="color: var(--color-tron-text)">
							<option value="">— Pick —</option>
							{#each animationOptions as o (o.value)}<option value={o.value} selected={o.value === animValue(anim.withdrawAnimation)}>{o.label}</option>{/each}
						</select>
					</label>
					<label class="block">
						<span style="color: var(--color-tron-text-secondary)">Fail</span>
						<select name="fail" required class="mt-1 w-full rounded border border-[var(--color-tron-border)] bg-black/30 px-2 py-1.5" style="color: var(--color-tron-text)">
							<option value="">— Pick —</option>
							{#each animationOptions as o (o.value)}<option value={o.value} selected={o.value === animValue(anim.failAnimation)}>{o.label}</option>{/each}
						</select>
					</label>
					<div class="flex justify-end gap-2">
						<button type="button" onclick={() => (changingAnimations = false)} class="rounded border border-[var(--color-tron-border)] px-3 py-1.5 text-[length:var(--anim-form-button)]" style="color: var(--color-tron-text)">Cancel</button>
						<button type="submit" class="rounded border border-[var(--color-tron-cyan)] bg-[var(--color-tron-cyan)]/15 px-4 py-1.5 text-[length:var(--anim-form-button)] font-bold text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/25">Save Animations</button>
					</div>
				</form>
			{:else}
				<dl class="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-[length:var(--anim-row-label)]">
					<dt style="color: var(--color-tron-text-secondary)">Grab</dt>
					<dd class="text-[length:var(--anim-name)] font-semibold" style="color: var(--color-tron-text)">{anim.grabAnimation?.name ?? '— Not Chosen —'}{#if anim.grabAnimation?.kind === 'sequence'}<span class="ml-1 text-[length:var(--anim-kind)] font-normal opacity-60">(Sequence)</span>{/if}</dd>
					<dt style="color: var(--color-tron-text-secondary)">Withdraw</dt>
					<dd class="text-[length:var(--anim-name)] font-semibold" style="color: var(--color-tron-text)">{anim.withdrawAnimation?.name ?? '— Not Chosen —'}{#if anim.withdrawAnimation?.kind === 'sequence'}<span class="ml-1 text-[length:var(--anim-kind)] font-normal opacity-60">(Sequence)</span>{/if}</dd>
					<dt style="color: var(--color-tron-text-secondary)">Fail</dt>
					<dd class="text-[length:var(--anim-name)] font-semibold" style="color: var(--color-tron-text)">{anim.failAnimation?.name ?? '— Not Chosen —'}{#if anim.failAnimation?.kind === 'sequence'}<span class="ml-1 text-[length:var(--anim-kind)] font-normal opacity-60">(Sequence)</span>{/if}</dd>
				</dl>
				{#if anim.animationsChangedAt}
					<p class="mt-1 text-[length:var(--anim-note)]" style="color: var(--color-tron-text-secondary)">Last Changed {when(anim.animationsChangedAt)}{anim.animationsChangedBy ? ` by ${anim.animationsChangedBy}` : ''}.</p>
				{/if}
			{/if}
		</section>

	<section class="rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] p-3 space-y-2">
		<div class="flex flex-wrap items-center justify-between gap-2">
			<div>
				<h3 class="text-[length:var(--stagecal-heading)] font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">Stage Calibration{#if data.robotName} · {data.robotName}{/if}</h3>
			</div>
			<a href={STAGE_CALIBRATION_HREF} class="rounded border border-[var(--color-tron-cyan)] bg-[var(--color-tron-cyan)]/15 px-4 py-1.5 text-[length:var(--stagecal-button)] font-bold text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/25">Open Stage Calibration</a>
		</div>
		<div class="grid grid-cols-1 gap-2 text-[length:var(--stagecal-item-name)] sm:grid-cols-2">
			<div class="rounded border border-[var(--color-tron-border)] bg-black/30 p-3">
				<div class="font-semibold" style="color: var(--color-tron-text)">Scan Position</div>
				<div class="mt-1 font-mono text-[length:var(--stagecal-value)]" style="color: var(--color-tron-cyan)">{fmt(calibration?.scanPosition ?? null)}</div>
			</div>
			<div class="rounded border border-[var(--color-tron-border)] bg-black/30 p-3">
				<div class="font-semibold" style="color: var(--color-tron-text)">Cart Location</div>
				<div class="mt-1 font-mono text-[length:var(--stagecal-value)]" style="color: var(--color-tron-cyan)">{fmt(calibration?.cartLocation ?? null)}</div>
				{#if calibration?.cartLocation && !calibration.cartLocation.tipAdjust}<div class="mt-1 text-[length:var(--stagecal-warning)] text-amber-300">Taught without a probed tip. Teach again.</div>{/if}
			</div>
		</div>
	</section>

		</div>
	</div>
	</details>
	<!-- History is its own page, one button away rather than a tab. -->
	<div class="flex justify-center pt-2">
		<a href="/manufacturing/cart-mfg/robot-arm/history" class="rounded-lg border border-[var(--color-tron-border)] px-5 py-2 text-[length:var(--history-button)] font-semibold transition-colors hover:border-[var(--color-tron-cyan)] hover:text-[var(--color-tron-cyan)]" style="color: var(--color-tron-text-secondary)">Open History</a>
	</div>
</div>

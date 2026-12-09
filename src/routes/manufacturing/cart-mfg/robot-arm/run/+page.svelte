<script lang="ts">
	import ArmLinkChip from '$lib/components/robot-arm/ArmLinkChip.svelte';
	/**
	 * Robot Arm — Wax fill (ARM-WAX-LOOP-B). ONE OT-2 run serves the loop: the
	 * protocol homes, takes ONE tip, probes it once, aspirates and parks the tip
	 * in the wax tube (the wax stays warm), pausing `ARM PARKED <i>`. Per cart:
	 * grab (arm, while the OT-2 is parked) → scan (the run goes to the scan
	 * position, the daemon reads the scanner) → decide (cart on the wax run, or
	 * the fail route) → fill (the protocol, back to the tube, re-aspirate, park)
	 * → withdraw (arm, while parked; on the last cart the run trashes its tip
	 * and homes meanwhile). This page is the driver: each step is a page action
	 * whose result lands on the ArmWaxFillRun before the next one starts, so a
	 * reload shows where the cycle is and Resume carries on. The waits are
	 * bounded server actions called until they report done.
	 *
	 * The rule (2026-10-29): the OT-2 and the arm may move at the same time as
	 * long as the OT-2 is not at the calibrator and not over the stage. The arm
	 * plays only while the robot reports the PARKED pause; the run leaves the
	 * tube only after the arm's play has settled.
	 *
	 * The fail route: a scan that fails (nothing read, or the cart is not a backed
	 * cart unless Setup accepts any barcode) sends `skip` (the gantry back to the tube), the arm plays the
	 * FAIL animation once the run is parked, and the loop ends failed.
	 */
	import { onDestroy, onMount } from 'svelte';
	import { enhance, deserialize } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import type { SubmitFunction } from '@sveltejs/kit';
	import { Playback } from '$lib/robot-arm/playback.svelte';
	import { ReturnHome, savedVisionCamera } from '$lib/robot-arm/return-home.svelte';
	import { HOME_LOOP_MS } from '$lib/robot-arm/home-calibration';
	import { openRobotSession } from '$lib/opentrons/direct-client';
	import { restartServerOverBridge } from '$lib/opentrons/fill-bridge-jobs';
	import type { RobotHealth } from '$lib/server/opentrons/health';
	import EmbeddedRunController from '$lib/components/manufacturing/EmbeddedRunController.svelte';
	import type { LoopView, LoopCycleView, CalibrationView } from '$lib/server/arm-wax-fill';
	import { BUCKET_LABEL, type ProfileBucket, type RunProfile } from '$lib/robot-arm/run-profile';
	// STEP-PROGRAM-1: the experimental Run Mode and its Step Program panel.
	import RunModeSection from '$lib/components/step-program/RunModeSection.svelte';
	import StepRunPanel from '$lib/components/step-program/StepRunPanel.svelte';
	import { FLOOR_PROBE_TIMEOUT_MS, floorUser, sendFloorControl } from '$lib/components/step-program/floor-path';
	import { newRecoverWatch, stepRecoverWatch, bimsQuiet, recoverLabel, type QuietReading } from '$lib/robot-arm/recover-watch';

	let { data, form } = $props();

	const STEP_LABEL: Record<string, string> = {
		grab: 'Grab',
		scan: 'Scan',
		decide: 'Check',
		fill: 'Fill',
		withdraw: 'Withdraw',
		done: 'Done',
		fail: 'Fail Animation',
		failed: 'Failed',
		stopped: 'Stopped'
	};
	const STEPS = ['grab', 'scan', 'decide', 'fill', 'withdraw'] as const;

	// ── page state ───────────────────────────────────────────────────────
	let loop = $state<LoopView | null>(data.activeLoop);
	// The Run card's robot menu (2026-11-05).
	let robotMenuOpen = $state(false);
	let switchingRobot = $state(false);

	// Recent Runs is hidden by default (2026-11-04); only an explicit Show is remembered as open.
	const RECENT_HIDDEN_KEY = 'robot-arm:run-recent-hidden';
	let recentHidden = $state(true);
	$effect(() => {
		try {
			recentHidden = localStorage.getItem(RECENT_HIDDEN_KEY) !== '0';
		} catch {
			/* storage unavailable — default to hidden */
		}
	});
	function setRecentHidden(value: boolean) {
		recentHidden = value;
		try {
			localStorage.setItem(RECENT_HIDDEN_KEY, value ? '1' : '0');
		} catch {
			/* ignore */
		}
	}
	let calibration = $state<CalibrationView | null>(data.calibration);
	$effect(() => {
		// A reload (invalidateAll after a save) refreshes both from the server.
		calibration = data.calibration;
		// A finished loop stays on screen until the next Start; a running one found on load takes over.
		if (!driving && data.activeLoop) loop = data.activeLoop;
	});

	let runs = $state(1);
	// Every run starts at Grab (Alejandro, 2026-12-07: Start At removed).
	// New Tip Rack: the protocol's tiprack_refilled — take the tip from A1 and reset the tracker on the robot.
	let newTipRack = $state(false);
	// Next Tip (2026-11-19): point the rack at its next fresh tip by hand; the next
	// loop's run starts exactly there. Saved the moment a slot is picked (Alejandro, 2026-12-08: no Set Next Tip button).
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
				note(`Next tip not set: ${r.error}`, 'error');
				nextTipPick = data.teach?.nextTipWell ?? 'A1';
				return;
			}
			note(String(r.data.success ?? `Next tip: ${nextTipPick}.`));
			await invalidateAll();
		} finally {
			busy = false;
		}
	}
	let driving = $state(false);
	let busy = $state(false);
	let pageError = $state<string | null>(null);
	let log = $state<{ at: string; text: string; level: 'info' | 'warn' | 'error' }[]>([]);
	let changingAnimations = $state(false);

	const currentCycle = $derived<LoopCycleView | null>(loop ? (loop.cycles[loop.cycles.length - 1] ?? null) : null);
	const robotId = $derived(data.settings.robotId);
	const anim = $derived(data.settings);
	// The robot runs the stage protocol (Wax_Filling_GEN7_ArmStage.py: fills the taught,
	// tip-neutral cart location, loads no deck) rather than the legacy carriage protocol.
	const stage = $derived(!!data.protocol?.declaresCartLocation);

	// ── Protocol on the robot (Setup): a stage fill from the library ──
	let deployLibraryId = $state('');
	let deploying = $state(false);
	let deployMsg = $state<{ text: string; ok: boolean } | null>(null);
	// Add a stage .py to the protocol LIBRARY (the /opentrons page uploads straight to a
	// robot and never files the .py; the picker and the run-start re-sync read the library).
	let libraryFile = $state<File | null>(null);
	let addingToLibrary = $state(false);
	async function addToLibrary() {
		if (!libraryFile || addingToLibrary) return;
		addingToLibrary = true;
		deployMsg = null;
		try {
			// The page's own action: files the .py as THE library row for that file name
			// and archives older copies, so the picker never offers a stale twin.
			const fd = new FormData();
			fd.set('file', libraryFile);
			const res = await fetch('?/addToLibrary', { method: 'POST', body: fd, headers: { 'x-sveltekit-action': 'true' } });
			const r = deserialize(await res.text());
			if (r.type === 'success') {
				deployMsg = { text: String((r.data as any)?.success ?? 'Added to the library.'), ok: true };
				deployLibraryId = String((r.data as any)?.libraryId ?? '');
				note(deployMsg.text);
			} else if (r.type === 'failure') {
				deployMsg = { text: `Could not add ${libraryFile.name} to the library: ${String((r.data as any)?.error ?? 'failed')}`, ok: false };
			} else {
				deployMsg = { text: `Could not add ${libraryFile.name} to the library: ${r.type === 'error' ? (r.error?.message ?? 'error') : 'unexpected response'}`, ok: false };
			}
			libraryFile = null;
			await invalidateAll();
		} catch (e) {
			deployMsg = { text: e instanceof Error ? e.message : String(e), ok: false };
		} finally {
			addingToLibrary = false;
		}
	}

	async function deployProtocol() {
		if (!deployLibraryId || deploying) return;
		deploying = true;
		deployMsg = null;
		const r = await post('deployProtocol', { libraryId: deployLibraryId });
		deploying = false;
		if (r.ok) {
			deployMsg = { text: String(r.data.success ?? 'Deployed.'), ok: true };
			note(deployMsg.text);
			deployLibraryId = '';
			await invalidateAll();
		} else {
			deployMsg = { text: r.error, ok: false };
			note(`Deploy failed: ${r.error}`, 'error');
		}
	}
	const animationOptions = $derived([
		...data.moveSets.map((m: { _id: string; name: string; keyframes: number }) => ({ value: `move_set:${m._id}`, label: `${m.name} (Move Set, ${m.keyframes} Poses)` })),
		...data.sequences.map((s: { _id: string; name: string; items: number }) => ({ value: `sequence:${s._id}`, label: `${s.name} (Sequence, ${s.items} Move Sets)` }))
	]);
	const animValue = (a: { kind: string; id: string } | null) => (a ? `${a.kind}:${a.id}` : '');

	function note(text: string, level: 'info' | 'warn' | 'error' = 'info') {
		log = [...log.slice(-199), { at: new Date().toLocaleTimeString(), text, level }];
	}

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

	// ── the arm steps (Animate Playback helper) ──────────────────────────
	const playback = new Playback();
	onDestroy(() => playback.destroy());

	/**
	 * Play one arm step and resolve when the play has ended and settled. The
	 * helper only calls onend after a finished play's settle (or a Stop); a
	 * play the Pi never reports the end of just stops running with an outcome,
	 * so a watchdog turns that into a failure instead of a hang.
	 */
	function playStep(action: 'cycleGrab' | 'cycleWithdraw' | 'cycleFail', title: string): Promise<{ ok: boolean; error?: string }> {
		return new Promise((resolve) => {
			let settled = false;
			let watchdog: ReturnType<typeof setInterval> | null = null;
			const done = (r: { ok: boolean; error?: string }) => {
				if (settled) return;
				settled = true;
				playback.onend = null;
				if (watchdog) clearInterval(watchdog);
				resolve(r);
			};
			playback.onend = () => {
				if (playback.outcome === 'finished') done({ ok: true });
				else done({ ok: false, error: playback.outcome ?? 'play did not finish' });
			};
			void playback.play(action, { loopId: loop!._id }, title, { loop: true }).then(() => {
				if (playback.error) return done({ ok: false, error: playback.error });
				watchdog = setInterval(() => {
					if (!playback.running && playback.outcome && playback.outcome !== 'finished') done({ ok: false, error: playback.outcome });
				}, 1000);
			});
		});
	}

	// ── the OT-2 run (one per loop; EmbeddedRunController only watches it) ─
	/** The robot's own run status, for the log; the server-side waits decide what it means. */
	function onRunStatus(status: string) {
		if (status === 'succeeded' || status === 'failed' || status === 'stopped') note(`OT-2 run ended ${status}.`, status === 'succeeded' ? 'info' : 'warn');
	}

	/**
	 * After `end` (the loop completed, stopped or failed): the server waits
	 * (bounded) for the run to finish — tip to the trash, home — and records its
	 * end on the wax run. Called until it reports done.
	 */
	async function finishRun() {
		for (let i = 0; i < 40; i++) {
			if (!loop || loop.runFinished || !loop.ending) return;
			const r = await post('loopFinish', { loopId: loop._id });
			if (!r.ok) {
				note(`Recording the OT-2 run's end: ${r.error}`, 'error');
				return;
			}
			loop = r.data.loop;
			if (r.data.done) {
				note(`OT-2 run finished ${r.data.status ?? ''}${loop!.error ? ` — ${loop!.error}` : ''}.`, r.data.status === 'succeeded' ? 'info' : 'warn');
				return;
			}
			note('Waiting for the OT-2 to trash its tip and home…');
		}
	}

	// ── the driver ───────────────────────────────────────────────────────
	let stopAsked = $state(false);

	async function fail(step: string, error: string) {
		note(`${STEP_LABEL[step] ?? step} failed: ${error}`, 'error');
		const r = await post('failLoop', { loopId: loop!._id, step, error });
		if (r.ok) loop = r.data.loop;
	}

	/**
	 * A *Done step refused because the arm did not reach its animation's end (the
	 * server read the arm). The loop stays open where it is: Resume plays that
	 * step again; nothing else moves. Returns true when it was that refusal.
	 */
	function arrivalMiss(r: { ok: false; error: string; status: number }): boolean {
		if (!r.error.startsWith('ARM DID NOT ARRIVE:')) return false;
		note(r.error, 'error');
		pageError = r.error;
		return true;
	}

	async function refreshLoop() {
		if (!loop) return;
		const r = await post('loopState', { loopId: loop._id });
		if (r.ok) loop = r.data.loop;
	}

	/**
	 * The arm Pi drives this loop (Setup "Arm Pi Drives The Loop", 2026-11-06): the
	 * page only watches — the loop's state every second and the Pi driver's notes.
	 * When the Pi stops driving a running loop (an arrival miss, an error), Resume
	 * hands it back to the Pi.
	 */
	async function watch() {
		if (driving || !loop) return;
		driving = true;
		pageError = null;
		note('The arm Pi drives this loop — this page only watches.');
		let lastNote: string | null = null;
		try {
			while (loop && (loop.status === 'running' || (loop.ending && !loop.runFinished))) {
				await new Promise((r) => setTimeout(r, 1000));
				const r = await post('loopState', { loopId: loop._id });
				if (r.ok) loop = r.data.loop;
				const st = await fetch('/api/robot-arm/wax-fill/driver')
					.then((x) => x.json())
					.then((x) => x.status as { running?: boolean; note?: string | null; error?: string | null } | null)
					.catch(() => null);
				if (st?.note && st.note !== lastNote) {
					note(`Arm Pi: ${st.note}`, st.error ? 'warn' : 'info');
					lastNote = st.note;
				}
				if (st && !st.running && loop?.status === 'running') {
					note(`The arm Pi stopped driving${st.error ? `: ${st.error}` : ''}. Resume hands the loop back to it.`, 'warn');
					break;
				}
			}
		} finally {
			driving = false;
			await invalidateAll();
		}
	}

	async function resumeArmDriver() {
		if (!loop) return;
		const r = await post('resumeArmDriver', { loopId: loop._id });
		if (!r.ok) {
			pageError = r.error;
			return;
		}
		loop = r.data.loop;
		void watch();
	}

	async function drive() {
		if (loop?.driver === 'arm-pi') return watch();
		if (driving || !loop) return;
		driving = true;
		pageError = null;
		try {
			while (loop && loop.status === 'running') {
				const cycle = loop.cycles[loop.cycles.length - 1];
				if (!cycle) break;
				const loopId = loop._id;
				const tag = `Loop ${cycle.index}/${loop.requestedRuns}`;
				if (cycle.step === 'grab') {
					if (stopAsked) {
						// The server ends the loop at a grab; a stop asked during a chained play leaves it running (the grabbed cart is filled first).
						await refreshLoop();
						if (loop?.status !== 'running') break;
					}
					// The run must be parked (tip in the wax tube) for this cart before the arm swings in;
					// the server refuses cycleGrab otherwise. The first grab waits for a SUCCESSFUL tip
					// calibration (ARM CALIBRATED) — never the probe itself: no tip, no arm (2026-11-06).
					note(
						cycle.index === 1
							? `${tag}: waiting for the OT-2 to home, take its tip and calibrate it successfully; the grab starts at ARM CALIBRATED.`
							: `${tag}: the OT-2 is clear of the stage — grab.`
					);
					let parked = false;
					let broke = false;
					while (!parked) {
						const w = await post('awaitParked', { loopId: loopId });
						if (stopAsked) {
							await refreshLoop();
							broke = true;
							break;
						}
						if (!w.ok) {
							await fail('grab', `the OT-2 did not report parked: ${w.error}`);
							broke = true;
							break;
						}
						loop = w.data.loop;
						if (loop!.status !== 'running') {
							broke = true;
							break;
						}
						parked = !!w.data.done;
						if (!parked) note(`${tag}: still waiting for the OT-2 to park…`);
					}
					if (broke) break;
					note(`${tag}: OT-2 parked — grab — playing "${loop?.grabAnimation?.name ?? ''}".`);
					const p = await playStep('cycleGrab', `Grab (Loop ${cycle.index})`);
					if (stopAsked) {
						// Stop ended the loop on the server while the arm was moving.
						await refreshLoop();
						break;
					}
					if (!p.ok) {
						await fail('grab', p.error ?? 'play failed');
						break;
					}
					const r = await post('cycleGrabDone', { loopId: loopId });
					if (!r.ok) {
						if (!arrivalMiss(r)) await fail('grab', r.error);
						break;
					}
					loop = r.data.loop;
				} else if (cycle.step === 'scan') {
					if (stopAsked) {
						await refreshLoop();
						if (loop?.status !== 'running') break;
					}
					if (!cycle.scanSeq) {
						// The scan sends the gantry over the stage: the run must be parked first
						// (on cycle 1 its start-up may still be finishing under the grab).
						let parkedForScan = false;
						let scanBroke = false;
						while (!parkedForScan) {
							const w = await post('awaitParked', { loopId: loopId });
							if (stopAsked) {
								await refreshLoop();
								scanBroke = true;
								break;
							}
							if (!w.ok) {
								await fail('scan', `the OT-2 did not report parked: ${w.error}`);
								scanBroke = true;
								break;
							}
							loop = w.data.loop;
							if (loop!.status !== 'running') {
								scanBroke = true;
								break;
							}
							parkedForScan = !!w.data.done;
							if (!parkedForScan) note(`${tag}: waiting for the OT-2 to finish its start-up and park before the scan…`);
						}
						if (scanBroke) break;
						note(`${tag}: sending the OT-2 to the scan position.`);
						const s = await post('cycleScanStart', { loopId: loopId });
						if (!s.ok) {
							await fail('scan', s.error);
							break;
						}
						loop = s.data.loop;
					}
					let pending = true;
					let broke = false;
					while (pending) {
						const r = await post('cycleScanRead', { loopId: loopId });
						if (!r.ok) {
							await fail('scan', r.error);
							broke = true;
							break;
						}
						loop = r.data.loop;
						pending = !!r.data.pending;
						if (pending) note(`${tag}: waiting for the OT-2 to reach the scan position…`);
					}
					if (broke || loop!.status !== 'running') break;
					const after = loop!.cycles[loop!.cycles.length - 1];
					if (after?.step === 'fail') note(`${tag}: ${after.error ?? 'the scan failed.'} Taking the fail route.`, 'warn');
					else if (after?.barcode) note(`${tag}: read ${after.barcode}.`);
				} else if (cycle.step === 'decide') {
					if (cycle.index === 1 && loop.startStep === 'decide' && !cycle.fillSeq) {
						// Started at the fill: the OT-2's start-up (home, tip, probe, park) must finish before the fill instruction.
						let parkedForFill = false;
						let fillBroke = false;
						while (!parkedForFill) {
							const w = await post('awaitParked', { loopId: loopId });
							if (!w.ok) {
								await fail('decide', `the OT-2 did not report parked: ${w.error}`);
								fillBroke = true;
								break;
							}
							loop = w.data.loop;
							if (loop!.status !== 'running') {
								fillBroke = true;
								break;
							}
							parkedForFill = !!w.data.done;
							if (!parkedForFill) note(`${tag}: waiting for the OT-2 to finish its start-up and park before the fill…`);
						}
						if (fillBroke) break;
					}
					note(`${tag}: ${data.settings.scanPresenceOnly ? `barcode ${cycle.barcode} read (barcode present only: not checked, not changed)` : `cart ${cycle.barcode} goes on the wax run`} — telling the OT-2 to fill.`);
					const r = await post('cycleDecide', { loopId: loopId });
					if (!r.ok) {
						await fail('decide', r.error);
						break;
					}
					loop = r.data.loop;
					const after = loop!.cycles[loop!.cycles.length - 1];
					if (after?.step === 'fail') note(`${tag}: ${after.error ?? 'the cart cannot be filled.'} Taking the fail route.`, 'warn');
				} else if (cycle.step === 'fill') {
					note(`${tag}: the OT-2 is filling ${cycle.barcode ?? 'the cart'} — waiting for its final row.`);
					let pending = true;
					let broke = false;
					while (pending) {
						const r = await post('cycleFillWait', { loopId: loopId });
						if (!r.ok) {
							await fail('fill', r.error);
							broke = true;
							break;
						}
						loop = r.data.loop;
						pending = !!r.data.pending;
					}
					if (broke || loop!.status !== 'running') break;
					note(`${tag}: filled — the OT-2 is on its way back to the wax.`);
				} else if (cycle.step === 'withdraw') {
					if (cycle.index === 1 && loop.startStep === 'withdraw') {
						// Started at the withdraw (a filled cart on the stage): once the OT-2 has parked, its first
						// cart is skipped so the protocol's count and the loop's stay in step; the arm withdraws
						// once the OT-2 is parked for cart 2.
						let skipBroke = false;
						if (!cycle.skipSeq) {
							let parkedFirst = false;
							while (!parkedFirst) {
								const w = await post('awaitParked', { loopId: loopId });
								if (!w.ok) {
									await fail('withdraw', `the OT-2 did not report parked: ${w.error}`);
									skipBroke = true;
									break;
								}
								loop = w.data.loop;
								if (loop!.status !== 'running') {
									skipBroke = true;
									break;
								}
								parkedFirst = !!w.data.done;
								if (!parkedFirst) note(`${tag}: waiting for the OT-2 to finish its start-up and park…`);
							}
						}
						let pendingSkip = !skipBroke;
						while (pendingSkip) {
							const r = await post('cycleSkipAhead', { loopId: loopId });
							if (!r.ok) {
								await fail('withdraw', r.error);
								skipBroke = true;
								break;
							}
							loop = r.data.loop;
							pendingSkip = !!r.data.pending;
							if (pendingSkip) note(`${tag}: the OT-2 skips its first cart and parks again…`);
						}
						if (skipBroke || loop!.status !== 'running') break;
					}
					if (!loop) break;
					const last = cycle.index >= loop.requestedRuns || loop.stopRequested;
					const chained = !last && data.settings.chainGrab && !!loop.grabAnimation;
					note(
						chained
							? `${tag}: withdraw + the next cart's grab as one arm path — playing "${loop.withdrawAnimation?.name ?? ''}" then "${loop.grabAnimation?.name ?? ''}".`
							: `${tag}: withdraw — playing "${loop.withdrawAnimation?.name ?? ''}"${last ? ' (last cart: the OT-2 trashes its tip and homes meanwhile)' : ''}.`
					);
					const p = await playStep('cycleWithdraw', chained ? `Withdraw + Grab (Loops ${cycle.index} → ${cycle.index + 1})` : `Withdraw (Loop ${cycle.index})`);
					if (stopAsked) {
						// Stop pressed while the arm was withdrawing ends the loop on the server; a Stop
						// pressed during the fill leaves it running and cycleWithdrawDone ends it below.
						await refreshLoop();
						if (loop?.status !== 'running') break;
					}
					if (!p.ok) {
						await fail('withdraw', p.error ?? 'play failed');
						break;
					}
					const r = await post('cycleWithdrawDone', { loopId: loopId });
					if (!r.ok) {
						if (!arrivalMiss(r)) await fail('withdraw', r.error);
						break;
					}
					loop = r.data.loop;
					const nextCycle = loop!.cycles[loop!.cycles.length - 1];
					note(
						r.data.next
							? `${tag} done — ${loop!.completedRuns} of ${loop!.requestedRuns} filled${nextCycle?.step === 'scan' ? '; the next cart is already on the stage' : ''}.`
							: `Run ${loop!.status}: ${loop!.completedRuns} of ${loop!.requestedRuns} filled${loop!.skippedRuns ? `, ${loop!.skippedRuns} skipped` : ''}.`
					);
				} else if (cycle.step === 'fail') {
					// The fail route: skip (the gantry back to the tube), the fail animation once parked, the loop ends failed.
					if (!cycle.skipSeq) note(`${tag}: fail route — sending the OT-2 back to the wax tube first.`);
					let pending = true;
					let broke = false;
					while (pending) {
						const r = await post('cycleFailPrepare', { loopId: loopId });
						if (!r.ok) {
							await fail('fail', `${r.error} — the cart is still on the stage`);
							broke = true;
							break;
						}
						loop = r.data.loop;
						pending = !!r.data.pending;
						if (pending) note(`${tag}: waiting for the OT-2 to park…`);
					}
					if (broke || loop!.status !== 'running') break;
					note(`${tag}: OT-2 parked — fail animation — playing "${loop?.failAnimation?.name ?? ''}".`);
					const p = await playStep('cycleFail', `Fail Animation (Loop ${cycle.index})`);
					if (stopAsked) {
						await refreshLoop();
						if (loop?.status !== 'running') break;
					}
					if (!p.ok) {
						await fail('fail', `${p.error ?? 'play failed'} — the cart may still be on the stage`);
						break;
					}
					const r = await post('cycleFailDone', { loopId: loopId });
					if (!r.ok) {
						if (!arrivalMiss(r)) await fail('fail', r.error);
						break;
					}
					loop = r.data.loop;
					// The fail route skips THIS loop; the run goes on (the while loop picks up the next grab).
					const what = STEP_LABEL[cycle.failedStep ?? 'scan']?.toLowerCase() ?? cycle.failedStep;
					note(
						loop!.status === 'running'
							? `${tag} skipped (${what} failed: ${cycle.error ?? ''}) — the fail animation played; on to the next cart.`
							: `Run ${loop!.status}: ${loop!.completedRuns} of ${loop!.requestedRuns} filled, ${loop!.skippedRuns} skipped (loop ${cycle.index}: ${what} failed).`,
						'warn'
					);
				} else {
					await refreshLoop();
					break;
				}
			}
			// However the loop ended, `end` went out (or could not): record the run's end.
			if (loop && loop.ending && !loop.runFinished) await finishRun();
			else if (loop && loop.status !== 'running' && loop.opentronsRunId && !loop.runFinished && !loop.ending) {
				note('The OT-2 run is still on the robot (parked or at the scan position) — press STOP RUN, or Reset, to end it.', 'warn');
			}
		} catch (e) {
			pageError = e instanceof Error ? e.message : String(e);
		} finally {
			driving = false;
			stopAsked = false;
			await invalidateAll();
		}
	}

	async function start() {
		if (busy || driving) return;
		busy = true;
		pageError = null;
		log = [];
		try {
			const r = await post('startLoop', { runs: String(runs), startAt: 'grab', tiprackRefilled: newTipRack ? 'true' : 'false' });
			if (!r.ok) {
				pageError = r.error;
				return;
			}
			loop = r.data.loop;
			note(`Run started: ${loop!.requestedRuns} loop${loop!.requestedRuns === 1 ? '' : 's'} (carts) on ${loop!.robot.name}${loop!.startStep && loop!.startStep !== 'grab' ? ` — starting at the ${STEP_LABEL[loop!.startStep] ?? loop!.startStep}` : ''}${newTipRack ? ' — new tip rack: the tip comes from A1' : ''}.`);
			// The box is for this start only: the next run uses the tracker again.
			newTipRack = false;
		} finally {
			busy = false;
		}
		void drive();
	}

	// Step Program mode: the same Runs / New Tip Rack / Next Tip start a step run (compiled from Setup on the server).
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

	async function stop() {
		if (!loop || busy) return;
		busy = true;
		try {
			stopAsked = true;
			const r = await post('stopLoop', { loopId: loop._id });
			if (!r.ok) {
				pageError = r.error;
				return;
			}
			loop = r.data.loop;
			if (r.data.stoppedArm) note(r.data.torqueOn ? 'Stopped — the arm is holding its position.' : 'Stopped, but torque could NOT be re-enabled — the arm may be limp.', r.data.torqueOn ? 'warn' : 'error');
			else if (loop!.status === 'running') note(r.data.message ?? 'Stop requested — the current fill and withdraw finish first.', 'warn');
			else note('Stopped.', 'warn');
			if (r.data.endSent) note('The OT-2 was told to end: it trashes its tip and homes.', 'warn');
			if (r.data.note) note(String(r.data.note), 'error');
			if (loop!.status !== 'running' && !driving) void finishRun();
		} finally {
			busy = false;
		}
	}

	// ── STOP RUN: halt now, then everything home ─────────────────────────
	// Unlike Stop (which lets the fill and withdraw finish), Stop run halts
	// where things stand: the arm's play is stopped, the OT-2 run (fill or
	// scan sweep) is stopped and the loop ends. Then, in this order — the arm
	// never moves until the OT-2 confirms it is home — the OT-2 homes every
	// axis and the arm runs the same Return to home the ARM CONNECTION card
	// drives (open the mouth, servo 2 home, every joint home, close the claw).
	type HaltPhase = 'halting' | 'letting_go' | 'ot2' | 'arm' | 'done' | 'error';
	let halt = $state<{ phase: HaltPhase; error: string | null; ot2Homed: boolean } | null>(null);
	const returnHome = new ReturnHome();
	let haltCamera: string | null = null;

	const STOP_RUN_CONFIRM =
		'STOP RUN — halt everything now and return to home?\n\n' +
		'• The arm stops where it is (torque stays on, it holds).\n' +
		'• The OT-2 run is stopped: a cart being filled is left part-filled and goes back to backed; a scan in progress is cancelled. The pipette keeps its tip.\n' +
		'• Then the OT-2 homes every axis, and only after it confirms home the arm runs Return to home — it OPENS THE MOUTH first, so a cart in the claw is released where the arm stands, then every joint goes home and the claw closes.\n\n' +
		'The loop ends stopped. Is the path clear?';

	const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

	async function stopRun() {
		if (!loop || busy || halt?.phase === 'halting' || halt?.phase === 'ot2' || halt?.phase === 'arm') return;
		if (!confirm(STOP_RUN_CONFIRM)) return;
		halt = { phase: 'halting', error: null, ot2Homed: false };
		returnHome.reset();
		busy = true;
		stopAsked = true;
		try {
			const r = await post('haltLoop', { loopId: loop._id });
			if (!r.ok) {
				halt = { phase: 'error', error: `Stop run failed: ${r.error}`, ot2Homed: false };
				note(`Stop run failed: ${r.error}`, 'error');
				if (!driving) stopAsked = false;
				return;
			}
			loop = r.data.loop;
			if (r.data.stoppedArm) note(r.data.torqueOn ? 'STOP RUN — the arm was stopped and is holding its position.' : 'STOP RUN — the arm was stopped, but torque could NOT be re-enabled; it may be limp.', r.data.torqueOn ? 'warn' : 'error');
			else note('STOP RUN — the loop ended where it stood.', 'warn');
			for (const n of r.data.robotNotes ?? []) note(`OT-2: ${n}.`, 'warn');
		} finally {
			busy = false;
		}
		// Let the step in progress see the stopped loop and let go (the fill's
		// controller reports the stopped run; the scan poll and the play poll end
		// within a second); carry on regardless after a while.
		halt = { phase: 'letting_go', error: null, ot2Homed: false };
		for (let i = 0; i < 40 && driving; i++) await sleepMs(500);
		await homeAfterHalt();
	}

	/** The home half of Stop run: OT-2 first, then the arm. Retryable on its own after a refusal. */
	async function homeAfterHalt() {
		if (!loop || returnHome.running) return;
		halt = { phase: 'ot2', error: null, ot2Homed: false };
		note('Homing the OT-2.');
		const h = await post('haltHomeGantry', { loopId: loop._id });
		if (!h.ok) {
			halt = { phase: 'error', error: `${h.error} The arm was NOT moved.`, ot2Homed: false };
			note(`OT-2 home refused: ${h.error} The arm was NOT moved.`, 'error');
			return;
		}
		for (const n of h.data?.notes ?? []) note(`OT-2: ${n}.`, 'warn');
		note(`OT-2 home confirmed${h.data?.waitedMs > 2000 ? ` (waited ${Math.round(h.data.waitedMs / 1000)} s for its run to stop)` : ''} — the arm returns home.`);
		halt = { phase: 'arm', error: null, ot2Homed: true };
		haltCamera = savedVisionCamera();
		await returnHome.run(haltCamera);
		const l = returnHome.loop;
		if (l?.error) {
			halt = { phase: 'error', error: l.error, ot2Homed: true };
			note(`Arm Return to home: ${l.error}`, 'error');
		} else {
			halt = { phase: 'done', error: null, ot2Homed: true };
			note(`Arm Return to home finished after ${l?.attempt ?? 0} attempt(s): ${l?.outcome ?? 'done'}. ${l?.clawClosed ? 'Claw closed.' : `Claw NOT confirmed closed${l?.clawError ? `: ${l.clawError}` : '.'}`}`, l?.clawClosed ? 'warn' : 'error');
		}
	}

	const haltStatus = $derived.by(() => {
		if (!halt) return null;
		const rl = returnHome.loop;
		switch (halt.phase) {
			case 'halting':
				return 'Stop run: stopping the arm and the OT-2…';
			case 'letting_go':
				return 'Stop run: waiting for the step in progress to let go…';
			case 'ot2':
				return 'Stop run: homing the OT-2…';
			case 'arm':
				if (rl?.closing) return 'Stop run: closing the claw…';
				return `Stop run: arm returning home — attempt ${rl?.attempt ?? 0} · ${Math.round(((returnHome.now - (rl?.startedAt ?? returnHome.now)) / 1000))} s of ${HOME_LOOP_MS / 1000} s${rl?.stopping ? ' · stopping after this jog, then closing the mouth…' : ''}`;
			case 'done':
				return `Stop run complete: OT-2 home, arm home (${rl?.outcome ?? 'done'}), ${rl?.clawClosed ? 'claw closed' : 'claw NOT confirmed closed'}.`;
			case 'error':
				return halt.error ?? 'Stop run failed.';
		}
	});
	const haltBusy = $derived(halt?.phase === 'halting' || halt?.phase === 'letting_go' || halt?.phase === 'ot2' || halt?.phase === 'arm');

	// ── OT-2 controls (the Robots board's card for this one robot) ────────
	// Health is the bridge heartbeat (ready / busy / hung / offline), polled
	// every 10 s from the same endpoint the board uses, so the dot stays fresh
	// without an invalidateAll in the middle of a loop. Restart (robot server),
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
		if (loop) note(text, level);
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
	 * Recover — the Robots board's one button (2026-11-03), plus this line's
	 * loop: the loop ends now (the arm's play is stopped if it is moving), the
	 * OT-2 force-reset aborts the wax run and clears the robot's own run and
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
				: 'This ENDS the running loop (stopping the arm if it is moving), ABORTS any active wax/reagent run on this robot and clears its run state. Carts are left as-is.',
			willRestart
				? 'The robot server will also be restarted (it boots for 2–3 min).'
				: 'If the robot server turns out to be hung or unreachable, it will also be restarted (2–3 min boot).'
		];
		if (!confirm(lines.join('\n'))) return;
		robotBusy = 'reset';
		robotMsg = null;
		stopAsked = true;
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
				// then comes BEFORE resetLoop stops the arm: with its maintenance run gone, a runner that has not
				// heard the end yet can never start a Safe Stop when the halted play misses its arrival.
				// On the lab iMac the floor helper tells the runner too, over the cables (it answers only for its runner's run).
				const activeId = data.stepProgram?.activeRun?._id;
				const by = floorUser(data);
				const local = activeId && by ? await sendFloorControl(fetch, activeId, 'abort', by, FLOOR_PROBE_TIMEOUT_MS) : null;
				const sr = await post('recoverStepRun');
				notes.push(sr.ok ? (sr.data.stepRun ? 'Step Program Run Ended.' : 'No Step Program Run Active.') : local?.result === 'sent' ? 'Step Program Run Ended.' : `Step Program Run Not Ended: ${sr.error}`);
				await forceReset();
			}
			const r = await post('resetLoop');
			if (!r.ok) notes.push(`Run reset failed: ${r.error}`);
			else if (r.data.loop) {
				loop = r.data.loop;
				if (r.data.stoppedArm) note(r.data.torqueOn ? 'Recover — the arm was stopped and is holding its position.' : 'Recover — the arm was stopped, but torque could NOT be re-enabled; it may be limp.', r.data.torqueOn ? 'warn' : 'error');
			}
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
			// The driver clears stopAsked itself when it winds down; nothing was driving otherwise.
			if (!driving) stopAsked = false;
			robotBusy = null;
			setTimeout(pollHealth, 3000);
		}
	}

	/**
	 * The blocking line's Cancel (2026-11-09): the wax run holding the robot
	 * with no loop running — left open by a loop that failed, or started on
	 * the Robots page — is cancelled here the way the Robots page cancels it
	 * (the robot run stops; filled carts are kept, the rest go back to backed).
	 */
	let cancellingRun = $state(false);
	async function cancelBlockingRun() {
		const run = data.blockingRun;
		if (!run || cancellingRun || busy || robotBusy) return;
		const lines = [
			`Cancel the wax run holding ${data.robotName ?? 'this robot'}?`,
			'',
			`Run …${run.runId.slice(-8)} · ${run.status}${run.operator ? ` · ${run.operator}` : ''}${run.startedAt ? ` · started ${new Date(run.startedAt).toLocaleString()}` : ''} · ${run.carts} cart${run.carts === 1 ? '' : 's'} on it.`,
			run.armLine ? 'It was left open by a robot-arm loop.' : 'It was started on the Robots page — make sure nobody is running it there.',
			'',
			'• The OT-2 run is stopped where it is; the pipette keeps its tip.',
			'• Carts the robot log shows fully filled are recorded wax-filled; the others go back to backed.'
		];
		if (!confirm(lines.join('\n'))) return;
		cancellingRun = true;
		pageError = null;
		try {
			const r = await post('cancelBlockingRun', { runId: run.runId });
			if (!r.ok) {
				pageError = `The wax run was not cancelled: ${r.error}`;
				return;
			}
			if (r.data.loop && loop && r.data.loop._id === loop._id) loop = r.data.loop;
			say(`Wax run …${run.runId.slice(-8)} cancelled.${r.data.warning ? ` ${r.data.warning}` : ''}`, 'warn');
		} finally {
			cancellingRun = false;
			await invalidateAll();
			setTimeout(pollHealth, 3000);
		}
	}

	/**
	 * Cancel during a Step Program run (spec §14.20): the same cancelBlockingRun
	 * action on the run's wax run, which stops the step run the normal way (Safe
	 * Stop). Its carts are sorted by the run's own end, once it has stopped:
	 * filled carts are recorded wax-filled, the others go back to backed.
	 */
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

	// ── Fill profile: where the OT-2 run's seconds went, from its own command log ──
	// GET /api/robot-arm/wax-fill/profile reads the run back from the robot (cached on
	// the loop once the run is over) and buckets it per cart and per station.
	let profile = $state<RunProfile | null>(null);
	let profileLoopId = $state<string | null>(null);
	let profileBusy = $state(false);
	let profileError = $state<string | null>(null);
	const PROFILE_COLUMNS: ProfileBucket[] = ['lift', 'tube', 'stage', 'scan', 'delay', 'atScan', 'parked', 'gap', 'calibrator', 'tiprack', 'trash', 'home', 'otherPause', 'other'];
	const shownBuckets = $derived(profile ? PROFILE_COLUMNS.filter((b) => profile!.phases.some((ph) => ph.buckets[b] > 0.05)) : []);
	const secs = (s: number) => (s >= 100 ? s.toFixed(0) : s.toFixed(1));

	async function loadProfile(id: string, refresh = false) {
		if (profileBusy) return;
		profileBusy = true;
		profileError = null;
		profileLoopId = id;
		try {
			const res = await fetch(`/api/robot-arm/wax-fill/profile?loopId=${encodeURIComponent(id)}${refresh ? '&refresh=1' : ''}`, { credentials: 'same-origin' });
			const body = await res.json().catch(() => ({}));
			if (!res.ok) {
				profile = null;
				profileError = body?.error ?? `HTTP ${res.status}`;
				return;
			}
			profile = body.profile ?? null;
		} catch (e) {
			profile = null;
			profileError = e instanceof Error ? e.message : String(e);
		} finally {
			profileBusy = false;
		}
	}

	const ctl = 'rounded border px-2.5 py-1 text-[length:var(--run-small-button)] font-medium transition-colors disabled:opacity-50';
	const ctlPlain = `${ctl} border-[var(--color-tron-border)] text-[var(--color-tron-text-secondary)] hover:border-[var(--color-tron-cyan)] hover:text-[var(--color-tron-text)]`;

	// The calibration for this robot's wax fill (scan position, tip-neutral cart
	// location, dispense depth, stage geometry) is taught on its own tab, the arm
	// line's Stage calibration studio; this page only shows what is taught.
	const STAGE_CALIBRATION_HREF = '/manufacturing/cart-mfg/robot-arm/calibrate/stage';

	const fmt = (p: { x: number; y: number; z: number } | null) => (p ? `x ${p.x.toFixed(2)} · y ${p.y.toFixed(2)} · z ${p.z.toFixed(2)}` : 'Not Taught');
	const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : '');
	const TILE_NEUTRAL = 'border-[var(--color-tron-border)] text-[var(--color-tron-text-secondary)]';
	const TILE_DONE = 'border-green-500/40 bg-green-900/15 text-green-300';
	const TILE_CURRENT = 'border-[var(--color-tron-cyan)] bg-[var(--color-tron-cyan)]/15 text-[var(--color-tron-cyan)]';
	const TILE_FAILED = 'border-red-500/50 bg-red-900/20 text-red-300';
	/** The cycle took (or is on) the fail route: a fifth tile shows the fail animation. */
	const onFailRoute = (cycle: LoopCycleView | null) => !!cycle && (cycle.step === 'fail' || !!cycle.failedStep);
	const stepClass = (cycle: LoopCycleView | null, step: string) => {
		if (!cycle) return TILE_NEUTRAL;
		const i = STEPS.indexOf(step as (typeof STEPS)[number]);
		if (onFailRoute(cycle)) {
			// Steps before the one that failed went fine; that one is red; the rest never ran.
			const f = STEPS.indexOf((cycle.failedStep ?? '') as (typeof STEPS)[number]);
			if (f >= 0 && i < f) return TILE_DONE;
			if (i === f) return TILE_FAILED;
			return TILE_NEUTRAL;
		}
		const cur = STEPS.indexOf(cycle.step as (typeof STEPS)[number]);
		if (cycle.step === 'done' || (cur > i && cur >= 0)) return TILE_DONE;
		if (cur === i) return TILE_CURRENT;
		if (cycle.step === 'failed' || cycle.step === 'stopped') return 'border-red-500/30 text-red-300/70';
		return TILE_NEUTRAL;
	};
	/** The fail-animation tile: playing (cyan), played (amber), or the route itself failed before it played (red). */
	const failTileClass = (cycle: LoopCycleView | null) => {
		if (cycle?.step === 'fail') return TILE_CURRENT;
		if (cycle?.failArmRunId) return 'border-amber-500/50 bg-amber-900/15 text-amber-300';
		if (cycle?.step === 'failed') return TILE_FAILED;
		return TILE_NEUTRAL;
	};
	// ── Step Program (STEP-PROGRAM-1 §10) ─────────────────────────────────
	// The selected robot is in Step Program mode: its panel replaces the loop controls.
	// A protocol loop still running (or a Stop Run still homing) keeps its own controls.
	// §14.14: an active step run always shows its panel, whatever the mode read says.
	const stepRunActive = $derived(!!data.stepProgram?.activeRun);
	// 2026-12-08: the run this page is showing is not something to fix. Its own "loop already running" /
	// "active wax run" line is left out of the Setup & Calibration warnings (Start stays blocked on the full list).
	const shownBlocking = $derived(
		data.readiness.blocking.filter((b) => {
			const ownWaxRun = !!data.blockingRun && b === data.blockingRun.line;
			if (loop && loop.status === 'running' && (b.startsWith('A loop is already running') || (ownWaxRun && (!loop.waxRunId || loop.waxRunId === data.blockingRun?.runId)))) return false;
			if (stepRunActive && ownWaxRun && data.stepProgram?.activeRun?.waxRunId === data.blockingRun?.runId) return false;
			return true;
		})
	);
	// The Run Mode toggle flips this at once (no page reload); a reload brings the saved mode.
	let runMode = $state<'protocol' | 'step-program'>('protocol');
	$effect(() => {
		runMode = data.stepProgram?.mode ?? 'protocol';
	});
	const stepMode = $derived((runMode === 'step-program' && !(loop && loop.status === 'running') && !haltBusy) || stepRunActive);

	// ── Text sizes, one set per section of the Run tab (2026-11-24) ──────────────
	// Each entry is a CSS variable --<section>-<name> used by that text only.
	// Change a size here. The comment after each lists every piece of text it sizes;
	// ‹name› is a value the page fills in. The tab bar uses TEXT_SIZES in +layout.svelte.
	const RUN_TEXT = {
		page: {
			title: '18px', // Wax Fill
			message: '16px', // ‹error›, ‹success›, ‹pageError›
			'section-toggle': '16px', // Setup & Calibration
			badge: '12px' // ‹blocking› To Fix
		},
		run: {
			'robot-bar': '16px', // ‹robotId› / No OT-2 Chosen, • ‹name›, No Health Data
			'small-button': '16px', // Stage Calibration, Lights / Lights On / Lights Off, Restarting… / Recovering… / Recover
			message: '13px', // ‹text›, ‹error›
			heading: '16px', // Run
			'main-button': '16px', // Resume, Stopping After This Cart… / Stop After This Cart, Stopping… / STOP RUN,
			//   Starting… / Start A Run Of ‹runs› Loop‹runs›
			'field-label': '16px', // Runs, New Tip Rack, Next Tip
			'field-value': '16px', // the number box,
			//   A1 … H12 (Next Tip), the text box
			notice: '16px', // Stop Run In Progress…,
			//   Stop run: stopping the arm and the OT-2… / Stop run: waiting for the step in progress to let go… / Stop run: homing the OT-2… / Stop run: closing the claw… / Stop run: arm returning home — attempt ‹attempt› · ‹now› s of ‹HOME_LOOP_MS› s‹mouth› / Stop run complete: OT-2 home, arm home (‹done›), ‹closed›. / Stop run failed.,
			//   Stop Returning, Try Again, FROZEN — return the arm to home by hand. ‹message›, ‹message›, ‹b›,
			//   Cancelling… / Cancel This Run
			status: '16px', // Loop ‹index› of ‹requestedRuns› · ‹completedRuns› filled, ‹skippedRuns› skipped, ‹name›,
			//   cart ‹barcode›
			badge: '12px', // ‹status›· driving / · paused in this browser
			'step-tile': '16px', // Grab / Scan / Check / Fill / Withdraw / Done / Fail Animation / Failed / Stopped
			detail: '13px', // Arm: ‹title› — ‹elapsedS› / ‹durationS› s, ‹warnings›, ‹settled›, ‹at› ‹text›
			cycles: '13px' // Cycles (‹cycles›), Step, Cart, Robot Run, Note, ‹index›,
			//   Grab / Scan / Check / Fill / Withdraw / Done / Fail Animation / Failed / Stopped,
			//   (fail route after Grab / Scan / Check / Fill / Withdraw / Done / Fail Animation / Failed / Stopped, fail animation played),
			//   ‹barcode›, ‹opentronsRunId›… ‹opentronsRunFinalStatus› / —, ‹error›
		},
		profile: {
			heading: '16px', // Fill Profile · Loop ‹profileLoopId›…
			message: '16px', // ‹profileError›, Reading The Run…
			note: '13px', // OT-2 run ‹runId›… ‹status› · ‹commandCount› commands, ‹totalS› s, read ‹generatedAt›.
			table: '13px' // Phase, Total s,
			//   Lifts / Tube / Stage / Scan move / Calibrator / Tip rack / Trash / Home / Delays / Parked (arm) / At scan / Other pauses / Gaps / Other,
			//   Lifts, Trips, Holes, ‹label›, ✓, ‹totalS›, ‹b› / —, ‹lifts›, ‹aspirates›, ‹holes›
		},
		setup: {
			heading: '16px', // Setup
			'channels-heading': '16px', // Channels To Fill
			'channel-letter': '20px', // A, B, C
			option: '14px', // Deck Position (1–24), the number box, Accept Any Barcode, Record Nothing, Saving / Saved / Not Saved
			warning: '13px', // The protocol on the robot fills all three rows; deploy the current stage.py.
			'protocol-line': '13px' // Protocol On ‹robotName›: ‹protocolName›, No wax-filling protocol on this robot.
		},
		protocol: {
			heading: '16px', // Protocol On The Robot
			file: '12px', // Stage Protocol, Carriage Protocol, ‹protocolName›,
			//   No wax-filling protocol on this robot yet.
			choose: '14px', // — Choose A Stage Protocol —,
			//   ‹protocolName› · File ‹fileHash8› Added ‹addedAt›· On The Robot Now / · Last Deployed ‹lastDeployedAt› / · Never Deployed Here
			'deploy-button': '14px', // Deploying… / Deploy To Robot
			library: '12px', // Add Stage.py To Library, Adding… / Add To Library
			message: '12px', // No Stage Protocol In The Library, ‹text›
			text: '16px' // nothing of its own (every line in Protocol On The Robot has its own size)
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
			heading: '16px', // Stage Calibration, ‹robotName›, ‹protocolName›
			button: '16px', // Open Stage Calibration
			'item-name': '12px', // Scan Position, Cart Location
			value: '12px', // x ‹x› · y ‹y› · z ‹z› / Not Taught
			warning: '12px' // Taught without a probed tip. Teach again.
		},
		history: {
			heading: '16px', // Recent Runs
			filter: '16px', // Show / Hide
			table: '16px', // Started, By, Robot, Filled, Status, Note, ‹startedAt›, ‹startedBy›, ‹name›,
			//   ‹completedRuns› / ‹requestedRuns›, ‹status›, ‹error›, Reading… / Profile
			button: '16px' // Open History
		},
		runmode: {
			heading: '16px', // Run Mode
			toggle: '14px', // Python Protocol, Step Program
			chip: '12px', // Experimental
			'field-label': '14px', // Fluid, Cart Check, Snapshot Max Age (min)
			'field-value': '14px', // Dry / Wax, Live / Pre-fetched, the number box
			message: '13px' // ‹error›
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
		title={stepRunActive ? 'Ends The Step Program Run' : 'Ends the loop, aborts any stale run and forces this robot back to idle; restarts the robot server if it is hung or unreachable'}
		class="rounded border border-red-500/60 bg-red-900/30 px-4 py-2 text-[length:var(--run-main-button)] font-bold text-red-200 hover:bg-red-900/50 disabled:opacity-40">
		{robotBusy === 'restart' ? 'Restarting…' : robotBusy === 'reset' ? 'Recovering…' : recoverLabel(recoverWatch, quietNow)}
	</button>
{/snippet}

<div class="space-y-3" style={runTextStyle}>
	<h2 class="text-[length:var(--page-title)] font-semibold" style="color: var(--color-tron-cyan)">Wax Fill</h2>

	{#if form?.error}<div class="rounded border border-red-500/40 bg-red-900/20 p-2 text-[length:var(--page-message)] text-red-300">{form.error}</div>{/if}
	{#if form?.success}<div class="rounded border border-green-500/30 bg-green-900/15 p-2 text-[length:var(--page-message)] text-green-300">{form.success}</div>{/if}
	{#if pageError}<div class="rounded border border-red-500/40 bg-red-900/20 p-2 text-[length:var(--page-message)] text-red-300">{pageError}</div>{/if}

	<!-- ── Run ───────────────────────────────────────────────────────── -->
	<section class="rounded-lg border border-[var(--color-tron-cyan)]/30 bg-[var(--color-tron-surface)]/40 p-4 space-y-3">
		<!-- The OT-2's card from the Robots board: health, Restart, Reset — plus Lights. -->
		<div class="rounded border px-3 py-2 text-[length:var(--run-robot-bar)] {health?.status === 'hung' ? 'border-red-500/50 bg-red-900/10' : 'border-[var(--color-tron-border)] bg-black/30'}" aria-label="Robot controls">
			<div class="flex flex-wrap items-center justify-between gap-2">
				<div class="flex min-w-0 items-center gap-2">
					<span class="h-2.5 w-2.5 shrink-0 rounded-full {healthDot(health?.status)}" title={health ? `${health.label}: ${health.detail}` : 'No health data'}></span>
					<!-- Robot menu (2026-11-05): the OT-2 the arm feeds, switchable here; not while a run is on. -->
					<div class="relative" onfocusout={(e) => { if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node | null)) robotMenuOpen = false; }}>
						<button type="button" onclick={() => (robotMenuOpen = !robotMenuOpen)} disabled={loop?.status === 'running' || switchingRobot}
							title={loop?.status === 'running' ? 'Not while a run is on' : 'Switch Robot'} aria-haspopup="menu" aria-expanded={robotMenuOpen}
							class="flex items-center gap-1 rounded border border-transparent px-1 py-0.5 font-semibold hover:border-[var(--color-tron-border)] disabled:opacity-100 disabled:hover:border-transparent"
							style="color: var(--color-tron-text)">
							<span class="truncate">{robotId ? (data.robotName ?? robotId) : 'No OT-2 Chosen'}</span>
							<svg class="h-3 w-3 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" style="color: var(--color-tron-text-secondary)"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7" /></svg>
						</button>
						{#if robotMenuOpen}
							<form method="POST" action="?/switchRobot" role="menu" use:enhance={() => { switchingRobot = true; return async ({ result, update }) => { switchingRobot = false; robotMenuOpen = false; if (result.type === 'failure') say(String((result.data as any)?.error ?? 'Switch failed.'), 'error'); else if (result.type === 'success') { await update(); health = data.health ?? null; say(`Robot: ${data.robotName ?? robotId}.`); } else await update(); }; }}
								class="absolute left-0 top-full z-20 mt-1 min-w-40 rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-primary)] p-1 shadow-lg">
								{#each data.robots as r (r._id)}
									<button type="submit" name="robotId" value={r._id} role="menuitem" disabled={switchingRobot}
										class="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-[length:var(--run-robot-bar)] hover:bg-[var(--color-tron-bg-tertiary)] {r._id === robotId ? 'text-[var(--color-tron-cyan)]' : ''}"
										style={r._id === robotId ? '' : 'color: var(--color-tron-text)'}>
										<span class="w-3 shrink-0">{r._id === robotId ? '•' : ''}</span>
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
					{:else if recoverShown && !stepRunActive && !(loop && loop.status === 'running')}
						{@render recoverButton()}
					{/if}
				</div>
			</div>
			{#if robotMsg}
				<p class="mt-1.5 text-[length:var(--run-message)] {robotMsg.level === 'error' ? 'text-red-300' : robotMsg.level === 'warn' ? 'text-amber-300' : ''}" style={robotMsg.level === 'info' ? 'color: var(--color-tron-text-secondary)' : ''}>{robotMsg.text}</p>
			{/if}
		</div>

		{#if stepMode}
			<!-- STEP-PROGRAM-1: Step Program mode — the same Run controls start a step run; the panel shows it. -->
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
						<button type="submit" disabled={busy || haltBusy || (!!loop && loop.status === 'running')}
							class="rounded-lg bg-green-600 px-5 py-2 text-[length:var(--run-main-button)] font-semibold text-white hover:bg-green-500 disabled:opacity-40">
							{busy ? 'Starting…' : `Start A Run Of ${runs} Loop${runs === 1 ? '' : 's'}`}
						</button>
					</form>
				</div>
			{/if}
			<StepRunPanel panel={data.stepProgram} {robotId} liveRunId={recoverWatch.last?.runner?.runId ?? null} recover={recoverShown && !bimsSilent ? recoverButton : undefined} />
		{:else}
		<div class="flex flex-wrap items-center justify-between gap-3">
			<h3 class="text-[length:var(--run-heading)] font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">Run</h3>
			{#if loop && loop.status === 'running'}
				<div class="flex items-center gap-4">
					{#if !driving}
						<button type="button" onclick={() => void (loop?.driver === 'arm-pi' ? resumeArmDriver() : drive())} disabled={busy}
							class="rounded border border-[var(--color-tron-cyan)] bg-[var(--color-tron-cyan)]/15 px-4 py-2 text-[length:var(--run-main-button)] font-bold text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/25 disabled:opacity-40">
							Resume
						</button>
					{/if}
					<button type="button" onclick={stop} disabled={busy || haltBusy || loop.stopRequested}
						title="Lets the cart being filled finish and the arm withdraw it, then ends the loop"
						class="rounded border border-red-500/50 bg-red-900/15 px-4 py-2 text-[length:var(--run-main-button)] font-bold text-red-300 hover:bg-red-900/25 disabled:opacity-40">
						{loop.stopRequested ? 'Stopping After This Cart…' : 'Stop After This Cart'}
					</button>
					<button type="button" onclick={stopRun} disabled={busy || haltBusy}
						title="Halts NOW: stops the arm and the OT-2 run where they are, then homes the OT-2 and runs the arm's Return to home"
						class="rounded border border-red-500 bg-red-600 px-4 py-2 text-[length:var(--run-main-button)] font-bold text-white hover:bg-red-500 disabled:opacity-40">
						{haltBusy ? 'Stopping…' : 'STOP RUN'}
					</button>
					{#if recoverShown && !bimsSilent}{@render recoverButton()}{/if}
				</div>
			{:else if haltBusy}
				<span class="text-[length:var(--run-notice)] font-semibold text-amber-300">Stop Run In Progress…</span>
			{:else}
				<form class="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-8 gap-y-3 pl-6" onsubmit={(e) => { e.preventDefault(); void start(); }}>
					<label class="flex items-center gap-3 text-[length:var(--run-field-label)]" style="color: var(--color-tron-text-secondary)">
						Runs
						<input type="number" min="1" max="500" bind:value={runs}
							class="w-20 rounded border border-[var(--color-tron-border)] bg-black/30 px-2 py-1.5 font-mono text-[length:var(--run-field-value)]" style="color: var(--color-tron-text)" />
					</label>
					<label class="flex items-center gap-3 text-[length:var(--run-field-label)]" style="color: var(--color-tron-text-secondary)"
						title="Tick after putting a fresh rack on the robot: the protocol takes its tip from A1 and resets the tip tracker on the robot (the protocol's Tiprack Refilled parameter). Leave off to keep taking the next fresh tip.">
						<input type="checkbox" autocomplete="off" bind:checked={newTipRack} class="rounded border-[var(--color-tron-border)] bg-black/40" />
						New Tip Rack
					</label>
					<label class="flex items-center gap-3 text-[length:var(--run-field-label)]" style="color: var(--color-tron-text-secondary)">
						Next Tip
						{#if newTipRack}
							<span class="font-mono" style="color: var(--color-tron-text)">A1</span>
						{:else}
							<select bind:value={nextTipPick} onchange={(e) => { nextTipPick = e.currentTarget.value; void saveNextTip(); }} disabled={busy || (!!loop && loop.status === 'running')} class="rounded border border-[var(--color-tron-border)] bg-black/30 px-2 py-1.5 font-mono text-[length:var(--run-field-value)] disabled:opacity-40" style="color: var(--color-tron-text)">
								{#each TIP_WELLS as w (w)}<option value={w}>{w}</option>{/each}
							</select>
						{/if}
					</label>
					<button type="submit" disabled={busy || haltBusy || data.readiness.blocking.length > 0}
						class="rounded-lg bg-green-600 px-5 py-2 text-[length:var(--run-main-button)] font-semibold text-white hover:bg-green-500 disabled:opacity-40">
						{busy ? 'Starting…' : `Start A Run Of ${runs} Loop${runs === 1 ? '' : 's'}`}
					</button>
				</form>
			{/if}
		</div>

		{#if haltStatus}
			<div class="flex flex-wrap items-center gap-2 rounded border p-2 text-[length:var(--run-notice)]
				{halt?.phase === 'error' ? 'border-red-500/60 bg-red-900/20 text-red-200' : halt?.phase === 'done' ? 'border-green-500/40 bg-green-900/15 text-green-200' : 'border-amber-500/50 bg-amber-900/15 text-amber-200'}">
				<span class="grow">{haltStatus}</span>
				{#if halt?.phase === 'arm' && returnHome.loop?.running}
					<button type="button" onclick={() => returnHome.stop(haltCamera)} disabled={returnHome.loop.stopping}
						title="Stops the arm within one jog, then closes the mouth"
						class="rounded border border-red-500 bg-red-900/30 px-2 py-0.5 font-semibold text-red-200 disabled:opacity-40">
						Stop Returning
					</button>
				{:else if halt?.phase === 'error' && loop && loop.status !== 'running'}
					<button type="button" onclick={() => void homeAfterHalt()}
						title={halt.ot2Homed ? 'Run the arm’s Return to home again (the OT-2 homes again first)' : 'Home the OT-2 again, then the arm'}
						class="rounded border border-amber-500 bg-amber-900/30 px-2 py-0.5 font-semibold text-amber-100">
						Try Again
					</button>
				{/if}
				{#if returnHome.result?.frozen}
					<span class="basis-full rounded border border-red-500/60 bg-red-900/20 p-2 text-red-200">FROZEN — return the arm to home by hand. {returnHome.result.message}</span>
				{:else if halt && (halt.phase === 'done' || halt.phase === 'error') && returnHome.result}
					<span class="basis-full">{returnHome.result.message}</span>
				{/if}
			</div>
		{/if}

		{#if !(loop && loop.status === 'running')}
			{#if shownBlocking.length}
				<ul class="space-y-1 rounded border border-amber-500/40 bg-amber-900/15 p-2 text-[length:var(--run-notice)] text-amber-200">
					{#each shownBlocking as b (b)}
						<li>
							· {b}
							{#if data.blockingRun && b === data.blockingRun.line}
								<button type="button" onclick={() => void cancelBlockingRun()} disabled={cancellingRun || busy || haltBusy || robotBusy !== null}
									title="Cancels this wax run from here, as the Robots page does: the OT-2 run is stopped, filled carts are kept and the others go back to backed"
									class="ml-1 rounded border border-red-500/50 bg-red-900/15 px-2 py-0.5 font-semibold text-red-300 hover:bg-red-900/25 disabled:opacity-40">
									{cancellingRun ? 'Cancelling…' : 'Cancel This Run'}
								</button>
							{/if}
						</li>
					{/each}
				</ul>
			{/if}
		{/if}

		{#if loop}
			<div class="rounded border border-[var(--color-tron-border)] bg-black/30 p-3 space-y-3">
				<div class="flex flex-wrap items-center justify-between gap-2 text-[length:var(--run-status)]">
					<span style="color: var(--color-tron-text)">
						<span class="font-semibold">Loop {currentCycle?.index ?? 0} of {loop.requestedRuns}</span>
						· {loop.completedRuns} filled{#if loop.skippedRuns} · {loop.skippedRuns} skipped{/if} · {loop.robot.name}
						{#if currentCycle?.barcode}· cart <span class="font-mono" style="color: var(--color-tron-cyan)">{currentCycle.barcode}</span>{/if}
					</span>
					<span class="rounded px-2 py-0.5 text-[length:var(--run-badge)] font-bold uppercase tracking-wider
						{loop.status === 'running' ? 'bg-[var(--color-tron-cyan)]/20 text-[var(--color-tron-cyan)]' : loop.status === 'completed' ? 'bg-green-900/30 text-green-300' : 'bg-red-900/30 text-red-300'}">
						{loop.status}{driving ? ' · driving' : loop.status === 'running' ? ' · paused in this browser' : ''}
					</span>
				</div>
				<div class="grid gap-2 {onFailRoute(currentCycle) ? 'grid-cols-6' : 'grid-cols-5'}">
					{#each STEPS as s (s)}
						<div class="rounded border px-2 py-2 text-center text-[length:var(--run-step-tile)] font-semibold {stepClass(currentCycle, s)}">{STEP_LABEL[s]}</div>
					{/each}
					{#if onFailRoute(currentCycle)}
						<div class="rounded border px-2 py-2 text-center text-[length:var(--run-step-tile)] font-semibold {failTileClass(currentCycle)}" title={currentCycle?.error ?? ''}>{STEP_LABEL.fail}</div>
					{/if}
				</div>
				{#if loop.error}<p class="text-[length:var(--run-message)] text-red-300">{loop.error}</p>{/if}
				{#if loop.opentronsRunId && loop.status !== 'running'}
					<div>
						<button type="button" onclick={() => void loadProfile(loop!._id)} disabled={profileBusy} class={ctlPlain}
							title="Read this loop's OT-2 run back from the robot and lay its seconds out per cart and per station">
							{profileBusy && profileLoopId === loop._id ? 'Reading The Run…' : 'Fill Profile'}
						</button>
					</div>
				{/if}

				{#if playback.running}
					<div class="text-[length:var(--run-detail)]" style="color: var(--color-tron-text-secondary)">
						Arm: {playback.title} — {playback.elapsedS.toFixed(0)} / {playback.durationS.toFixed(0)} s
						{#if playback.warnings.length}<span class="text-amber-300">· {playback.warnings.join(' ')}</span>{/if}
					</div>
				{:else if playback.settled}
					<div class="text-[length:var(--run-detail)]" style="color: var(--color-tron-text-secondary)">{playback.settled}</div>
				{/if}

				{#if loop.opentronsRunId && !loop.runFinished}
					<!-- The loop's one run, for the whole loop. Watch only: its ARM pauses are the loop's to resume, never the controller's auto-resume. -->
					<EmbeddedRunController robotId={loop.robot._id} robotName={loop.robot.name} opentronsRunId={loop.opentronsRunId} autoResumeInitial={false} lockArmPauses={true} onStatusChange={onRunStatus} />
				{/if}

				{#if log.length}
					<ul class="max-h-56 space-y-0.5 overflow-y-auto font-mono text-[length:var(--run-detail)]">
						{#each log as l, i (i)}
							<li class={l.level === 'error' ? 'text-red-300' : l.level === 'warn' ? 'text-amber-300' : ''} style={l.level === 'info' ? 'color: var(--color-tron-text-secondary)' : ''}>
								<span class="opacity-60">{l.at}</span> {l.text}
							</li>
						{/each}
					</ul>
				{/if}

				{#if loop.cycles.length > 1 || loop.status !== 'running'}
					<details class="text-[length:var(--run-cycles)]">
						<summary class="cursor-pointer" style="color: var(--color-tron-text-secondary)">Cycles ({loop.cycles.length})</summary>
						<table class="mt-2 w-full text-left text-[length:var(--run-cycles)]">
							<thead style="color: var(--color-tron-text-secondary)"><tr><th class="pr-2">#</th><th class="pr-2">Step</th><th class="pr-2">Cart</th><th class="pr-2">Robot Run</th><th>Note</th></tr></thead>
							<tbody>
								{#each loop.cycles as c (c.index)}
									<tr style="color: var(--color-tron-text)">
										<td class="pr-2">{c.index}</td>
										<td class="pr-2">{STEP_LABEL[c.step] ?? c.step}{#if c.failedStep} <span class="opacity-60">(fail route after {STEP_LABEL[c.failedStep]?.toLowerCase() ?? c.failedStep}{c.failArmRunId ? ', fail animation played' : ''})</span>{/if}</td>
										<td class="pr-2 font-mono">{c.barcode ?? '—'}</td>
										<td class="pr-2 font-mono">{c.opentronsRunId ? `${c.opentronsRunId.slice(0, 8)}… ${c.opentronsRunFinalStatus ?? ''}` : '—'}</td>
										<td class={c.error ? 'text-red-300' : ''}>{c.error ?? ''}</td>
									</tr>
								{/each}
							</tbody>
						</table>
					</details>
				{/if}
			</div>
		{/if}
		{/if}
	</section>

	<!-- ── Fill profile (where the OT-2 run's seconds went) ─────────────── -->
	{#if profileLoopId}
		<section class="rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] p-4 space-y-2" aria-label="Fill profile">
			<div class="flex flex-wrap items-center justify-between gap-2">
				<h3 class="text-[length:var(--profile-heading)] font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">Fill Profile · Loop <span class="font-mono normal-case tracking-normal">{profileLoopId.slice(0, 8)}…</span></h3>
				<div class="flex items-center gap-1">
					<button type="button" onclick={() => void loadProfile(profileLoopId!, true)} disabled={profileBusy} class={ctlPlain} title="Read the run from the robot again (the saved profile is replaced)">
						{profileBusy ? 'Reading…' : 'Re-Read From The Robot'}
					</button>
					<button type="button" onclick={() => { profile = null; profileLoopId = null; profileError = null; }} class={ctlPlain}>Hide</button>
				</div>
			</div>
			{#if profileError}<p class="text-[length:var(--profile-message)] text-red-300">{profileError}</p>{/if}
			{#if profile}
				<p class="text-[length:var(--profile-note)]" style="color: var(--color-tron-text-secondary)">
					OT-2 run <span class="font-mono">{profile.runId.slice(0, 8)}…</span> {profile.status ?? ''} · {profile.commandCount} commands{#if profile.totalS != null} · {secs(profile.totalS)} s{/if} · read {when(profile.generatedAt)}.
				</p>
				<div class="overflow-x-auto">
					<table class="w-full text-left text-[length:var(--profile-table)]">
						<thead style="color: var(--color-tron-text-secondary)">
							<tr>
								<th class="pr-3 py-1">Phase</th>
								<th class="pr-3">Total s</th>
								{#each shownBuckets as b (b)}<th class="pr-3">{BUCKET_LABEL[b]}</th>{/each}
								<th class="pr-3">Lifts</th>
								<th class="pr-3">Trips</th>
								<th>Holes</th>
							</tr>
						</thead>
						<tbody>
							{#each profile.phases as ph, i (i)}
								<tr style="color: var(--color-tron-text)">
									<td class="pr-3 py-0.5">{ph.label}{#if ph.outcome === 'filled'} <span class="text-green-300">✓</span>{/if}</td>
									<td class="pr-3 font-mono font-semibold">{secs(ph.totalS)}</td>
									{#each shownBuckets as b (b)}<td class="pr-3 font-mono">{ph.buckets[b] > 0.05 ? secs(ph.buckets[b]) : '—'}</td>{/each}
									<td class="pr-3 font-mono">{ph.counts.lifts}</td>
									<td class="pr-3 font-mono">{ph.counts.aspirates}</td>
									<td class="font-mono">{ph.counts.holes}</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
				{#if profile.notes.length}
					<ul class="space-y-0.5 text-[length:var(--profile-note)] text-amber-300">
						{#each profile.notes as n, i (i)}<li>· {n}</li>{/each}
					</ul>
				{/if}
			{:else if profileBusy}
				<p class="text-[length:var(--profile-message)]" style="color: var(--color-tron-text-secondary)">Reading The Run…</p>
			{/if}
		</section>
	{/if}

	<!-- Setup, animations, protocol and the stage calibration summary fold away once a run is on; they open by themselves while something blocks a start. -->
	<details class="rounded-lg border border-[var(--color-tron-border)] p-3" open={!loop || shownBlocking.length > 0}>
	<summary class="cursor-pointer text-[length:var(--page-section-toggle)] font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">
		Setup &amp; Calibration
		{#if shownBlocking.length}<span title={shownBlocking.join('\n')} class="ml-2 cursor-help rounded border border-amber-500/40 bg-amber-900/15 px-2 py-0.5 text-[length:var(--page-badge)] font-semibold normal-case tracking-normal text-amber-200">{shownBlocking.length} To Fix</span>{/if}
	</summary>
	<div class="mt-3 grid grid-cols-1 gap-4 lg:grid-cols-2">
		<!-- ── Setup ─────────────────────────────────────────────────── -->
		<section class="rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] p-4">
			<div class="flex items-center justify-between gap-3">
				<h3 class="text-[length:var(--setup-heading)] font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">Setup</h3>
				{#if setupError}<span class="text-[length:var(--setup-option)] font-semibold text-red-300">Not Saved: {setupError}</span>
				{:else if setupSaving}<span class="text-[length:var(--setup-option)]" style="color: var(--color-tron-text-secondary)">Saving</span>
				{:else if setupSaved}<span class="text-[length:var(--setup-option)] text-green-300">Saved</span>{/if}
			</div>
			<form method="POST" action="?/saveSetup" bind:this={setupForm} use:enhance={setupEnhance} onchange={saveSetupNow} onsubmit={(e) => { if (!setupForm?.checkValidity()) e.preventDefault(); }}
				class="mt-3 space-y-3 text-[length:var(--setup-option)]">
				{#if !stage}
					<label class="block">
						<span style="color: var(--color-tron-text-secondary)">Deck Position (1–24)</span>
						<input name="cartPosition" type="number" min="1" max="24" value={data.settings.cartPosition} required
							class="mt-1 w-full rounded border border-[var(--color-tron-border)] bg-black/30 px-2 py-1.5 font-mono" style="color: var(--color-tron-text)" />
					</label>
				{/if}
				<fieldset class="rounded border border-[var(--color-tron-border)] p-2">
					<legend class="px-1 text-[length:var(--setup-channels-heading)]" style="color: var(--color-tron-text-secondary)">Channels To Fill</legend>
					<div class="flex flex-wrap gap-4">
						<label class="flex items-center gap-2" style="color: var(--color-tron-text)"><input type="checkbox" name="channelA" checked={data.settings.channels.a} /> <span class="text-[length:var(--setup-channel-letter)]">A</span></label>
						<label class="flex items-center gap-2" style="color: var(--color-tron-text)"><input type="checkbox" name="channelB" checked={data.settings.channels.b} /> <span class="text-[length:var(--setup-channel-letter)]">B</span></label>
						<label class="flex items-center gap-2" style="color: var(--color-tron-text)"><input type="checkbox" name="channelC" checked={data.settings.channels.c} /> <span class="text-[length:var(--setup-channel-letter)]">C</span></label>
					</div>
					<p class="mt-1 text-[length:var(--setup-warning)]" style="color: var(--color-tron-text-secondary)">
						{#if data.protocol && !data.protocol.declaresChannels}<span class="text-amber-300">The protocol on the robot fills all three rows; deploy the current stage .py.</span>{/if}
					</p>
				</fieldset>
				<!-- STEP-PROGRAM-1: Run Mode toggle; its Step Program settings save with the rest of Setup, on each change. -->
				<RunModeSection panel={data.stepProgram} robotId={data.settings.robotId} bind:mode={runMode} />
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
				<div class="flex items-center gap-3">
					<span class="text-[length:var(--setup-protocol-line)]" style="color: var(--color-tron-text-secondary)">
						{#if data.protocol}
							Protocol On {data.robotName}: <span class="font-mono">{data.protocol.protocolName}</span>
						{:else if data.settings.robotId}
							<span class="text-amber-300">No wax-filling protocol on this robot.</span>
						{/if}
					</span>
				</div>
			</form>

			<!-- Protocol on the robot: a stage fill from the library -->
			{#if data.settings.robotId}
				<div class="mt-4 border-t border-[var(--color-tron-border)] pt-3 text-[length:var(--protocol-text)]">
					<div class="flex items-center justify-between gap-2">
						<span class="text-[length:var(--protocol-heading)] font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">Protocol On The Robot</span>
					</div>
					<p class="mt-1 text-[length:var(--protocol-file)]" style="color: var(--color-tron-text-secondary)">
						{#if data.protocol}
							{#if data.protocol.declaresCartLocation}Stage Protocol:{:else}Carriage Protocol:{/if}
							<span class="font-mono" style="color: var(--color-tron-text)">{data.protocol.protocolName}</span>
						{:else}
							<span class="text-amber-300">No wax-filling protocol on this robot yet.</span>
						{/if}
					</p>
					<div class="mt-2 flex items-center gap-2">
						<select bind:value={deployLibraryId} disabled={deploying || loop?.status === 'running'}
							class="min-w-0 flex-1 rounded border border-[var(--color-tron-border)] bg-black/30 px-2 py-1.5 text-[length:var(--protocol-choose)] disabled:opacity-40" style="color: var(--color-tron-text)">
							<option value="">— Choose A Stage Protocol —</option>
							{#each data.protocolOptions as o (o.libraryId)}
								<option value={o.libraryId}>
									{o.protocolName} · File {o.fileHash8}{o.addedAt ? ` Added ${new Date(o.addedAt).toLocaleString()}` : ''}{o.onRobot ? ' · On The Robot Now' : o.lastDeployedAt ? ` · Last Deployed ${new Date(o.lastDeployedAt).toLocaleDateString()}` : ' · Never Deployed Here'}
								</option>
							{/each}
						</select>
						<button type="button" onclick={() => void deployProtocol()} disabled={!deployLibraryId || deploying || loop?.status === 'running' || stepRunActive}
							title={stepRunActive ? 'Step Program Run Active' : undefined}
							class="rounded border border-[var(--color-tron-cyan)] bg-[var(--color-tron-cyan)]/15 px-4 py-1.5 text-[length:var(--protocol-deploy-button)] font-bold text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/25 disabled:opacity-40">
							{deploying ? 'Deploying…' : 'Deploy To Robot'}
						</button>
					</div>
					{#if data.protocolOptions.length === 0}
						<p class="mt-1 text-[length:var(--protocol-message)] text-amber-300">No Stage Protocol In The Library</p>
					{/if}
					<div class="mt-2 flex flex-wrap items-center gap-2">
						<label class="flex min-w-0 flex-1 items-center gap-2 text-[length:var(--protocol-library)]" style="color: var(--color-tron-text-secondary)">
							<span class="shrink-0">Add Stage .py To Library</span>
							<input type="file" accept=".py" disabled={addingToLibrary}
								onchange={(e) => (libraryFile = (e.currentTarget as HTMLInputElement).files?.[0] ?? null)}
								class="min-w-0 flex-1 text-[length:var(--protocol-library)] file:mr-2 file:rounded file:border file:border-[var(--color-tron-border)] file:bg-black/30 file:px-2 file:py-1 file:text-[length:var(--protocol-library)] file:text-[var(--color-tron-text)]" />
						</label>
						<button type="button" onclick={() => void addToLibrary()} disabled={!libraryFile || addingToLibrary}
							class="rounded border border-[var(--color-tron-border)] px-3 py-1 text-[length:var(--protocol-library)] hover:border-[var(--color-tron-cyan)] disabled:opacity-40" style="color: var(--color-tron-text)">
							{addingToLibrary ? 'Adding…' : 'Add To Library'}
						</button>
					</div>
					{#if deployMsg}
						<p class="mt-1 text-[length:var(--protocol-message)] {deployMsg.ok ? 'text-green-300' : 'text-red-300'}">{deployMsg.text}</p>
					{/if}
				</div>
			{/if}

		</section>

		<!-- Right column: the animations the run plays, with the stage calibration it runs on directly under them -->
		<div class="min-w-0 space-y-3">
		<!-- ── Animations ────────────────────────────────────────────── -->
		<section class="rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] p-3">
			<div class="flex items-center justify-between">
				<h3 class="text-[length:var(--anim-heading)] font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">Animations</h3>
				{#if !changingAnimations}
					<button type="button" onclick={() => (changingAnimations = true)} disabled={loop?.status === 'running'}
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
				<h3 class="text-[length:var(--stagecal-heading)] font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">Stage Calibration{#if data.robotName} · {data.robotName}{/if}{#if data.protocol} · <span class="font-mono normal-case tracking-normal">{data.protocol.protocolName}</span>{/if}</h3>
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

		<!-- ── History ───────────────────────────────────────────────────── -->
		{#if data.recentLoops.length}
			<section class="rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] p-3">
				<div class="flex items-center justify-between gap-2">
					<h3 class="text-[length:var(--history-heading)] font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">Recent Runs</h3>
					<button
						type="button"
						onclick={() => setRecentHidden(!recentHidden)}
						class="min-h-[36px] rounded border px-3 text-[length:var(--history-filter)]"
						style="border-color: var(--color-tron-cyan); color: var(--color-tron-cyan)"
						aria-expanded={!recentHidden}
					>
						{recentHidden ? 'Show' : 'Hide'}
					</button>
				</div>
				{#if !recentHidden}
				<table class="mt-2 w-full text-left text-[length:var(--history-table)]">
					<thead style="color: var(--color-tron-text-secondary)"><tr><th class="pr-3 py-1">Started</th><th class="pr-3">By</th><th class="pr-3">Robot</th><th class="pr-3">Filled</th><th class="pr-3">Status</th><th class="pr-3">Note</th><th></th></tr></thead>
					<tbody>
						{#each data.recentLoops as l (l._id)}
							<tr style="color: var(--color-tron-text)">
								<td class="pr-3 py-1">{when(l.startedAt)}</td>
								<td class="pr-3">{l.startedBy ?? ''}</td>
								<td class="pr-3">{l.robot.name}</td>
								<td class="pr-3 font-mono">{l.completedRuns} / {l.requestedRuns}</td>
								<td class="pr-3 {l.status === 'completed' ? 'text-green-300' : l.status === 'failed' ? 'text-red-300' : 'text-amber-300'}">{l.status ? l.status[0].toUpperCase() + l.status.slice(1) : ''}</td>
								<td class="pr-3 text-[length:var(--history-table)]" style="color: var(--color-tron-text-secondary)">{l.error ?? ''}</td>
								<td class="py-1">
									{#if l.opentronsRunId}
										<button type="button" onclick={() => void loadProfile(l._id)} disabled={profileBusy} class={ctlPlain} title="Where this loop's OT-2 run spent its seconds">
											{profileBusy && profileLoopId === l._id ? 'Reading…' : 'Profile'}
										</button>
									{/if}
								</td>
							</tr>
						{/each}
					</tbody>
				</table>
				{/if}
			</section>
		{/if}
		</div>
	</div>
	</details>
	<!-- History is its own page, one button away rather than a tab. -->
	<div class="flex justify-center pt-2">
		<a href="/manufacturing/cart-mfg/robot-arm/history" class="rounded-lg border border-[var(--color-tron-border)] px-5 py-2 text-[length:var(--history-button)] font-semibold transition-colors hover:border-[var(--color-tron-cyan)] hover:text-[var(--color-tron-cyan)]" style="color: var(--color-tron-text-secondary)">Open History</a>
	</div>
</div>

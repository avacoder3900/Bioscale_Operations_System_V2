<script lang="ts">
	import ArmLinkChip from '$lib/components/robot-arm/ArmLinkChip.svelte';
	/**
	 * Stage Calibration Studio — the robot-arm line's own calibration studio.
	 *
	 * Organised exactly like the Deck Calibration Studio (deck-calibration/
	 * +page.svelte) — pickers · 2D plane with grid, click / box selection and an
	 * anchor hole · Jog with Move to hole + Capture offset · Tip calibration with
	 * the fixture teach · Offset → selection with Apply / Shift whole grid / Undo
	 * · Tour / Fill motion · Set position → selection · Align selection → anchor ·
	 * Recent edits — but for ONE Gen7 cartridge on an elevated single-cart stage
	 * instead of a 24-slot deck, so:
	 *
	 *   • the "labware" is the cartridge: 12 wax holes laid out rigidly from the
	 *     taught FIRST hole (row 1, gate 4) + the cart's rotation, each with its
	 *     own correction (hole offsets) — what Apply / Set position / Align edit;
	 *   • there is no deck definition and nothing to upload: every value is sent
	 *     to the stage protocol as run-time parameters at each run start;
	 *   • the stage has its own Z frame, so the DISPENSE DEPTH (how far into the
	 *     hole the tip end goes when wax is dispensed) is taught here too.
	 *
	 * Tip frames, as in the Studio: the first hole is taught with a PROBED tip
	 * and stored tip-neutral (live − that tip's calibrator adjust); every move-to
	 * applies the current tip's adjust; the scan position is taught with NO tip.
	 *
	 * LIFT RULE: before EVERY gantry move this page makes — pick up a tip, go
	 * to the calibrator, a hole, the dispense height, the scan position, drop a
	 * tip — the pipette goes ALL THE WAY UP (lift(): a Z-only home), and the
	 * move that follows is a PLANNED move (forceDirect false), which the OT-2
	 * runs as XY at the top and then straight down. The arm and its stage stand
	 * above anything the planner knows about, so no arc height or direct travel
	 * is safe here. The stage protocol does the same (lift() in
	 * Wax_Filling_GEN7_ArmStage.py). Only the short vertical moves over a hole
	 * stay direct.
	 */
	import { onDestroy, onMount } from 'svelte';
	import { enhance, deserialize } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import { RobotSession, openRobotSession, type RobotSessionState } from '$lib/opentrons/direct-client';
	import { restartServerOverBridge } from '$lib/opentrons/fill-bridge-jobs';
	import type { RobotHealth } from '$lib/server/opentrons/health';
	import TransportPill from '$lib/components/opentrons/TransportPill.svelte';
	import type { CalibrationView } from '$lib/server/arm-wax-fill';
	import {
		HOLE_OFFSET_LIMIT_MM,
		LINE_FOR_SIZE,
		STAGE_LINE_SPEC,
		STAGE_PREJUMP_MM,
		STAGE_ROTATION_DEFAULT_DEG,
		WAX_HOLE_DEPTH_MM,
		depthFromLive,
		dispenseZ,
		lineTargets,
		type PipetteSize,
		type StageHole,
		type StageLine
	} from '$lib/robot-arm/stage-geometry';

	let { data, form } = $props();

	const WAX_FILL_HREF = '/manufacturing/cart-mfg/robot-arm/run';
	const robotId = $derived(data.robotId as string | null);
	const robotName = $derived((data.robotName as string | null) ?? 'robot');
	/**
	 * The tube rack (slot 10) and tip rack (slot 11) have the ARM LINE's own pages
	 * (2026-11-19): robot-arm/calibrate/tube-rack and tip-rack, the Studio on the
	 * arm line's offsets. Before, these links opened the normal Deck Calibration
	 * Studio, so teaching B07's tube rack for the arm moved B07's normal wax fill.
	 * This page's own tube / tip loads ask for the arm line too (rackLine 'arm').
	 */
	const armRackHref = (page: 'tube-rack' | 'tip-rack') =>
		`/manufacturing/cart-mfg/robot-arm/calibrate/${page}${robotId ? `?robot=${encodeURIComponent(robotId)}` : ''}`;

	// ── Pipette Size: which fill this page teaches (2026-12-07) ──────────────
	// p20 = the wax holes (20 µL rack, probe Z = zCalWax); p300 = the reagent
	// wells (200 µL rack, probe Z = zCalReagent). Neither is picked on arrival and
	// nothing is remembered: the operator picks the size and the mount every visit.
	// Picking a size puts that fill's stage protocol on the robot when it is not
	// there yet ("Updating Protocol", motion locked meanwhile), once per version.
	let size = $state<PipetteSize | null>(null);
	let updatingProtocol = $state(false);
	const line = $derived<StageLine>(size ? LINE_FOR_SIZE[size] : 'wax');
	const L = $derived(data.lines[line]);
	const spec = $derived(STAGE_LINE_SPEC[line]);
	const tipProfile = $derived<'wax' | 'reagent'>(line === 'reagent' ? 'reagent' : 'wax');
	const pip = $derived(L.teach?.pipette ?? 'p20');
	const tipUl = $derived(L.teach?.tipUl ?? 20);
	const zCalKey = $derived(L.teach?.zCalKey ?? 'zCalWax');

	// ── the cartridge on the stage ───────────────────────────────────────────
	let calibration = $state<CalibrationView | null>(L.calibration);

	// Recent Edits is hidden by default (2026-11-04); only an explicit Show is remembered as open.
	const EDITS_HIDDEN_KEY = 'robot-arm:stage-recent-edits-hidden';
	let editsHidden = $state(true);
	$effect(() => {
		try {
			editsHidden = localStorage.getItem(EDITS_HIDDEN_KEY) !== '0';
		} catch {
			/* storage unavailable — default to hidden */
		}
	});
	function setEditsHidden(value: boolean) {
		editsHidden = value;
		try {
			localStorage.setItem(EDITS_HIDDEN_KEY, value ? '1' : '0');
		} catch {
			/* ignore */
		}
	}
	$effect(() => {
		calibration = L.calibration;
	});
	const rim = $derived(calibration?.cartLocation ?? null);
	const taught = $derived(!!calibration?.holes);
	// Untaught: draw the lattice at the origin so the plane still shows the cart's shape.
	const rotation = $derived(calibration?.stageRotationDeg ?? STAGE_ROTATION_DEFAULT_DEG);
	const wells = $derived<StageHole[]>(calibration?.holes ?? lineTargets(line, 0, 0, 0, rotation));
	// Orientation arrows on the plane: the gate direction (gate 4 → 1) and the row
	// direction (row 1 → 3) of the lattice as it sits on the deck at this rotation.
	const gateDir = $derived.by(() => {
		const a = wells[0], b = wells[3];
		return { x: b.rigid.x - a.rigid.x, y: b.rigid.y - a.rigid.y };
	});
	const rowDir = $derived.by(() => {
		const a = wells[0], b = wells[8];
		return { x: b.rigid.x - a.rigid.x, y: b.rigid.y - a.rigid.y };
	});
	const facing = $derived.by(() => {
		const d = gateDir;
		const ax = Math.abs(d.x), ay = Math.abs(d.y);
		if (ay >= ax) return d.y < 0 ? 'gates run toward you (front); gate 4 at the back' : 'gates run away from you (back); gate 4 nearest you';
		return d.x < 0 ? 'gates run right → left; gate 4 on the right' : 'gates run left → right; gate 4 on the left';
	});
	const wellByName = $derived(new Map(wells.map((w) => [w.name, w] as const)));
	const depthMm = $derived(calibration?.dispenseDepth?.mm ?? null);

	// ── Selection (as the Studio) ────────────────────────────────────────────
	let selection = $state<Set<string>>(new Set());
	const selCount = $derived(selection.size);
	let anchorWell = $state<string | null>(null);
	const anchor = $derived.by(() => {
		if (anchorWell && selection.has(anchorWell)) return anchorWell;
		return wells.find((w) => selection.has(w.name))?.name ?? null;
	});
	let deselectMode = $state(false);
	function toggleWell(name: string, additive: boolean) {
		if (deselectMode) {
			const next = new Set(selection);
			next.delete(name);
			selection = next;
			return;
		}
		const next = new Set(additive ? selection : []);
		if (selection.has(name) && additive) next.delete(name);
		else {
			next.add(name);
			anchorWell = name;
		}
		if (!additive && selection.has(name) && selection.size === 1) next.clear();
		selection = next;
	}
	function clearSelection() {
		selection = new Set();
	}
	function selectAll() {
		selection = new Set(wells.map((w) => w.name));
	}
	function deselectAll() {
		selection = new Set();
		refWell = null;
		nominal = null;
		deselectMode = false;
		boxing = false;
		boxStart = null;
		boxNow = null;
	}
	function onWindowKeydown(e: KeyboardEvent) {
		if (e.key === 'Escape') deselectAll();
	}

	// ── Canvas geometry (viewBox = deck mm around the cart; y flipped) ──────
	let zoom = $state(1);
	let showGrid = $state(true);
	let showRigid = $state(true);
	const wellR = $derived(spec.diameter / 2); // real bore — the cart is small enough to draw to scale
	const VIEW_PAD = 6;
	const bounds = $derived.by(() => {
		const xs = wells.flatMap((w) => [w.x, w.rigid.x, w.reagent.x]);
		const ys = wells.flatMap((w) => [w.y, w.rigid.y, w.reagent.y]);
		return { x0: Math.min(...xs) - VIEW_PAD, x1: Math.max(...xs) + VIEW_PAD, y0: Math.min(...ys) - VIEW_PAD, y1: Math.max(...ys) + VIEW_PAD };
	});
	function cy(y: number): number {
		return bounds.y1 - y;
	}
	let svgEl = $state<SVGSVGElement | null>(null);
	let boxing = $state(false);
	let boxStart = $state<{ x: number; y: number } | null>(null);
	let boxNow = $state<{ x: number; y: number } | null>(null);
	function toDeck(e: PointerEvent): { x: number; y: number } | null {
		if (!svgEl) return null;
		const pt = svgEl.createSVGPoint();
		pt.x = e.clientX;
		pt.y = e.clientY;
		const ctm = svgEl.getScreenCTM();
		if (!ctm) return null;
		const loc = pt.matrixTransform(ctm.inverse());
		return { x: loc.x, y: bounds.y1 - loc.y };
	}
	function onCanvasPointerDown(e: PointerEvent) {
		if (e.button !== 0) return;
		const d = toDeck(e);
		if (!d) return;
		boxing = true;
		boxStart = d;
		boxNow = d;
		(e.target as Element).setPointerCapture?.(e.pointerId);
	}
	let hover = $state<{ x: number; y: number } | null>(null);
	const hoverNearest = $derived.by(() => {
		if (!hover || !wells.length) return null;
		let best: StageHole | null = null,
			bestD = Infinity;
		for (const w of wells) {
			const ddx = w.x - hover.x,
				ddy = w.y - hover.y,
				d = ddx * ddx + ddy * ddy;
			if (d < bestD) {
				bestD = d;
				best = w;
			}
		}
		return best ? { well: best, dist: Math.sqrt(bestD) } : null;
	});
	function onCanvasPointerMove(e: PointerEvent) {
		hover = toDeck(e);
		if (boxing) boxNow = hover;
	}
	function onCanvasPointerUp(e: PointerEvent) {
		if (!boxing || !boxStart || !boxNow) {
			boxing = false;
			return;
		}
		const x0 = Math.min(boxStart.x, boxNow.x),
			x1 = Math.max(boxStart.x, boxNow.x);
		const y0 = Math.min(boxStart.y, boxNow.y),
			y1 = Math.max(boxStart.y, boxNow.y);
		const moved = Math.abs(x1 - x0) > 0.5 || Math.abs(y1 - y0) > 0.5;
		if (moved) {
			const hits = wells.filter((w) => w.x >= x0 && w.x <= x1 && w.y >= y0 && w.y <= y1).map((w) => w.name);
			if (deselectMode) {
				const next = new Set(selection);
				for (const h of hits) next.delete(h);
				selection = next;
			} else {
				const next = e.shiftKey ? new Set(selection) : new Set<string>();
				for (const h of hits) next.add(h);
				selection = next;
			}
		}
		boxing = false;
		boxStart = null;
		boxNow = null;
	}
	const boxRect = $derived.by(() => {
		if (!boxing || !boxStart || !boxNow) return null;
		const x = Math.min(boxStart.x, boxNow.x);
		const yTop = Math.max(boxStart.y, boxNow.y);
		return { x, y: cy(yTop), w: Math.abs(boxNow.x - boxStart.x), h: Math.abs(boxNow.y - boxStart.y) };
	});

	// ── Captured / manual offset, set-position, undo (as the Studio) ─────────
	let dx = $state(0),
		dy = $state(0),
		dz = $state(0);
	let setX = $state(0),
		setY = $state(0),
		setZ = $state(0);
	$effect(() => {
		if (anchor) {
			const w = wellByName.get(anchor);
			if (w) {
				setX = +w.x.toFixed(3);
				setY = +w.y.toFixed(3);
				setZ = +w.z.toFixed(3);
			}
		}
	});
	type Vec3 = { x: number; y: number; z: number };
	type Edit = { wellName: string; delta: Vec3 };
	let undoStack = $state<{ edits: Edit[]; label: string }[]>([]);
	// nominal carries the tip state it was read in (the critical point drops by the
	// tip length when a tip goes on), so a capture across a tip change is refused.
	let nominal = $state<{ x: number; y: number; z: number; hasTip: boolean } | null>(null);
	let refWell = $state<string | null>(null);
	const APPROACH_Z_MM = 2; // "Move to hole" parks the tip end this far above the rim

	// ── Messages / actions ───────────────────────────────────────────────────
	let msg = $state<string | null>(null);
	let errMsg = $state<string | null>(null);
	let busy = $state(false);
	function clearMsg() {
		msg = null;
		errMsg = null;
	}
	async function postAction(action: string, fields: Record<string, string>) {
		clearMsg();
		busy = true;
		try {
			const fd = new FormData();
			fd.set('line', line);
			for (const [k, v] of Object.entries(fields)) fd.set(k, v);
			const res = await fetch(`?/${action}`, { method: 'POST', body: fd, headers: { 'x-sveltekit-action': 'true' } });
			const result = deserialize(await res.text());
			if (result.type === 'failure') {
				errMsg = (result.data as any)?.error ?? 'Action failed';
				return null;
			}
			if (result.type === 'error') {
				errMsg = result.error?.message ?? 'Action failed';
				return null;
			}
			const out = (result as any).data ?? {};
			if (out.calibration) calibration = out.calibration;
			await invalidateAll();
			return out;
		} catch (e) {
			errMsg = e instanceof Error ? e.message : 'Request failed';
			return null;
		} finally {
			busy = false;
		}
	}

	// Core apply: each hole by its own delta (the server translates the whole cart
	// when every hole gets the same delta). Recorded for undo unless this IS an undo.
	async function applyEdits(edits: Edit[], label: string, record = true) {
		const r = await postAction('applyPerWell', {
			edits: JSON.stringify(edits.map((e) => ({ wellName: e.wellName, dx: e.delta.x, dy: e.delta.y, dz: e.delta.z }))),
			label
		});
		if (r && record) undoStack = [...undoStack, { edits, label }];
		return r;
	}
	function applyMsg(verb: string, r: any): string {
		const rej = r.failed?.length ? ` ⚠ ${r.failed.length} skipped (${r.failed.map((f: any) => `${f.wellName}: ${f.reason}`).join('; ')}).` : '';
		const how = r.mode === 'translate' ? ' (whole cart moved)' : '';
		return `${verb} to ${r.applied} hole(s)${how} — saved to BIMS.${rej}`;
	}
	async function applyToSelection() {
		if (selection.size === 0) {
			errMsg = 'Select at least one hole';
			return;
		}
		if (dx === 0 && dy === 0 && dz === 0) {
			errMsg = 'Capture or enter a non-zero offset';
			return;
		}
		const r = await applyEdits([...selection].map((wellName) => ({ wellName, delta: { x: dx, y: dy, z: dz } })), `offset (${dx}, ${dy}, ${dz})`);
		if (r) {
			msg = applyMsg('Applied', r);
			clearSelection();
		}
	}
	async function applyGlobalShift() {
		if (dx === 0 && dy === 0 && dz === 0) {
			errMsg = 'Capture (or type) a non-zero offset first';
			return;
		}
		if (!confirm(`Shift the whole cart (all 12 holes) by dx=${dx} dy=${dy} dz=${dz}? This moves the taught first hole; per-hole corrections stay.`)) return;
		const r = await applyEdits(wells.map((w) => ({ wellName: w.name, delta: { x: dx, y: dy, z: dz } })), `shift whole cart (${dx}, ${dy}, ${dz})`);
		if (r) {
			msg = applyMsg('Whole cart shifted', r);
			clearSelection();
		}
	}
	async function applyAbsolute() {
		if (selection.size === 0) {
			errMsg = 'Select one or more holes';
			return;
		}
		const a = anchor ? wellByName.get(anchor) : null;
		if (!a) {
			errMsg = 'Anchor hole not found';
			return;
		}
		const d = { x: +(setX - a.x).toFixed(3), y: +(setY - a.y).toFixed(3), z: +(setZ - a.z).toFixed(3) };
		if (d.x === 0 && d.y === 0 && d.z === 0) {
			errMsg = 'Position equals current — nothing to change';
			return;
		}
		const names = [...selection];
		const r = await applyEdits(
			names.map((wellName) => ({ wellName, delta: d })),
			`set ${anchor} → (${setX}, ${setY}, ${setZ})${names.length > 1 ? ` + ${names.length - 1} more` : ''}`
		);
		if (r) msg = names.length === 1 ? `Set ${anchor} to (${setX}, ${setY}, ${setZ}) — saved to BIMS.` : applyMsg(`Set anchor ${anchor} → (${setX}, ${setY}, ${setZ}); moved`, r);
	}
	// Align: every other selected hole snaps back onto the rigid lattice, carrying
	// the anchor's correction — the stage's "clean grid ruled by the anchor".
	async function alignSelectionToAnchor() {
		if (selection.size < 2) {
			errMsg = 'Select the holes to align — at least 2, anchor included';
			return;
		}
		const a = anchor ? wellByName.get(anchor) : null;
		if (!a) {
			errMsg = 'Click the anchor hole last';
			return;
		}
		const edits: Edit[] = [];
		let already = 0;
		for (const name of selection) {
			if (name === a.name) continue;
			const w = wellByName.get(name);
			if (!w) continue;
			const d = { x: +(a.offset.dx - w.offset.dx).toFixed(3), y: +(a.offset.dy - w.offset.dy).toFixed(3), z: 0 };
			if (d.x === 0 && d.y === 0) {
				already++;
				continue;
			}
			edits.push({ wellName: name, delta: d });
		}
		if (!edits.length) {
			msg = `Nothing to move — the selection already sits on the lattice ruled by ${a.name}.`;
			return;
		}
		if (!confirm(`Align ${edits.length} hole(s) to anchor ${a.name}?\nEach snaps onto the cartridge's rigid 6 × 9 mm lattice carrying ${a.name}'s correction (${a.offset.dx}, ${a.offset.dy}). Z is untouched.${already ? `\n(${already} already aligned.)` : ''}\nUndo reverts the whole alignment.`)) return;
		const r = await applyEdits(edits, `align ${edits.length} to ${a.name}`);
		if (r) {
			msg = applyMsg(`Aligned to ${a.name}`, r);
			clearSelection();
		}
	}
	async function undoLast() {
		const last = undoStack[undoStack.length - 1];
		if (!last) {
			errMsg = 'Nothing to undo';
			return;
		}
		const r = await applyEdits(
			last.edits.map((e) => ({ wellName: e.wellName, delta: { x: -e.delta.x, y: -e.delta.y, z: -e.delta.z } })),
			'',
			false
		);
		if (r) {
			undoStack = undoStack.slice(0, -1);
			msg = `Undid ${last.label} on ${r.applied} hole(s).`;
		}
	}

	// ── Robot session + maintenance run ──────────────────────────────────────
	let robotSession: RobotSession | null = null;
	let robotConn = $state<RobotSessionState | null>(null);
	$effect(() => {
		const id = robotId;
		if (!id) return;
		const s = new RobotSession(id);
		robotSession = s;
		s.subscribe((st) => (robotConn = st));
		void s.open();
		return () => {
			s.close();
			robotSession = null;
		};
	});
	let runId = $state<string | null>(null);
	let pipetteId = $state<string | null>(null);
	let pipetteMount = $state<string | null>(null);
	let pipetteName = $state<string | null>(null);
	let desiredMount = $state<'left' | 'right' | null>(null);
	let connecting = $state(false);
	let stepSize = $state(1);
	let zAxis = $state<'leftZ' | 'rightZ'>('leftZ');
	/** Both pickers set and no protocol upload under way: only then may a run open. */
	const pickersReady = $derived(!!size && !!desiredMount && !updatingProtocol);

	/**
	 * Pipette Size picked. The other fill's selection, undo and nominal point mean
	 * nothing here, so they go; the tip cursor follows the size's rack. When the
	 * robot does not hold this fill's stage protocol yet it is uploaded now, once
	 * (the server keeps it on the robot, so the next pick of this size is instant).
	 */
	async function pickSize(next: PipetteSize) {
		if (runId || updatingProtocol || next === size) return;
		clearMsg();
		size = next;
		selection = new Set();
		undoStack = [];
		nominal = null;
		refWell = null;
		tipWell = L.teach?.nextTipWell ?? 'A1';
		if (L.protocolReady) return;
		updatingProtocol = true;
		try {
			const fd = new FormData();
			fd.set('size', next);
			const res = await fetch('?/pipetteSize', { method: 'POST', body: fd, headers: { 'x-sveltekit-action': 'true' } });
			const result = deserialize(await res.text());
			if (result.type === 'failure' || result.type === 'error') {
				size = null;
				errMsg = result.type === 'failure' ? ((result.data as any)?.error ?? 'Protocol Update Failed.') : (result.error?.message ?? 'Protocol Update Failed.');
				return;
			}
			const out = (result as any).data ?? {};
			if (out.success) msg = out.success;
			await invalidateAll();
			tipWell = L.teach?.nextTipWell ?? 'A1';
		} catch (e) {
			size = null;
			errMsg = e instanceof Error ? e.message : 'Protocol Update Failed.';
		} finally {
			updatingProtocol = false;
		}
	}
	let liveX = $state<number | null>(null);
	let liveY = $state<number | null>(null);
	let liveZ = $state<number | null>(null);
	const locked = $derived(!!data.loopRunning);

	async function apiRaw(path: string, init?: RequestInit): Promise<{ status: number; ok: boolean; body: any }> {
		const doFetch = robotSession ? robotSession.fetchRoute.bind(robotSession) : fetch;
		const res = await doFetch(path, { ...init, credentials: 'same-origin', headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) } });
		const text = await res.text();
		let body: any = null;
		try {
			body = text ? JSON.parse(text) : null;
		} catch {
			body = text;
		}
		return { status: res.status, ok: res.ok, body };
	}
	async function api(path: string, init?: RequestInit): Promise<any> {
		const { status, ok, body } = await apiRaw(path, init);
		if (!ok) throw new Error(`${init?.method ?? 'GET'} ${path} → HTTP ${status}: ${body?.message ?? (typeof body === 'string' ? body : JSON.stringify(body))}`);
		return body;
	}
	const mx = (tail: string) => `/api/opentrons-lab/robots/${robotId}/maintenance/${runId}/${tail}`;

	async function startMaintenance(opts: { keepProtocolRun?: boolean } = {}): Promise<'open' | 'protocolRun' | 'failed'> {
		clearMsg();
		if (!size || !desiredMount || updatingProtocol) {
			errMsg = updatingProtocol ? 'Updating Protocol. Wait For It To Finish.' : 'Pick A Pipette Size And A Pipette Mount.';
			return 'failed';
		}
		connecting = true;
		try {
			const path = `/api/opentrons-lab/robots/${robotId}/maintenance`;
			const r = await apiRaw(path, { method: 'POST', body: JSON.stringify({ mount: desiredMount, keepProtocolRun: opts.keepProtocolRun === true }) });
			if (opts.keepProtocolRun && r.status === 409 && r.body?.code === 'PROTOCOL_RUN_OPEN') return 'protocolRun';
			if (!r.ok) throw new Error(`POST ${path} → HTTP ${r.status}: ${r.body?.message ?? (typeof r.body === 'string' ? r.body : JSON.stringify(r.body))}`);
			const res = r.body;
			runId = res.runId ?? null;
			pipetteId = res.pipetteId ?? null;
			pipetteMount = res.mount ?? null;
			pipetteName = res.pipetteName ?? null;
			zAxis = pipetteMount === 'right' ? 'rightZ' : 'leftZ';
			msg = pipetteId ? `Run open: ${pipetteName} on ${pipetteMount}.` : 'Run opened but no pipette could be loaded — jog will fail.';
			return 'open';
		} catch (e) {
			errMsg = e instanceof Error ? e.message : String(e);
			return 'failed';
		} finally {
			connecting = false;
		}
	}
	async function stopMaintenance() {
		if (!runId) return;
		busy = true;
		try {
			if (hasTip && pipetteId) await api(mx('drop-tip'), { method: 'POST', body: JSON.stringify({ pipetteId }) }).catch(() => null);
			await api(`/api/opentrons-lab/robots/${robotId}/maintenance/${runId}`, { method: 'DELETE' });
		} catch (e) {
			errMsg = e instanceof Error ? e.message : String(e);
		} finally {
			runId = pipetteId = pipetteMount = pipetteName = null;
			liveX = liveY = liveZ = null;
			hasTip = false;
			tipAdjust = null;
			nominal = null;
			refWell = null;
			busy = false;
		}
	}
	onDestroy(() => {
		if (runId) {
			try {
				fetch(`/api/opentrons-lab/robots/${robotId}/maintenance/${runId}`, { method: 'DELETE', credentials: 'same-origin', keepalive: true });
			} catch {
				/* best-effort */
			}
		}
	});
	async function refreshPosition() {
		if (!runId || !pipetteId) return;
		try {
			const res = await api(mx('position'), { method: 'POST', body: JSON.stringify({ pipetteId }) });
			if (res?.position) {
				liveX = res.position.x;
				liveY = res.position.y;
				liveZ = res.position.z;
			}
		} catch (e) {
			errMsg = `Position read failed: ${e instanceof Error ? e.message : String(e)}`;
		}
	}
	async function act(fn: () => Promise<void>) {
		if (!runId || !pipetteId) {
			errMsg = 'Open a maintenance run first';
			return;
		}
		if (locked) {
			errMsg = 'A wax-fill loop is running on this robot.';
			return;
		}
		clearMsg();
		busy = true;
		try {
			await fn();
		} catch (e) {
			errMsg = e instanceof Error ? e.message : String(e);
		} finally {
			busy = false;
		}
	}
	const homeRobot = () =>
		act(async () => {
			await api(mx('home'), { method: 'POST', body: JSON.stringify({}) });
			await refreshPosition();
		});
	const jogAxis = (axis: string, distance: number) =>
		act(async () => {
			await api(mx('jog'), { method: 'POST', body: JSON.stringify({ pipetteId, axis, distance }) });
			await refreshPosition();
		});
	/**
	 * ALL THE WAY UP: home only the pipette's Z axis (top of travel). Called
	 * before every move between stations; the planned move after it travels at
	 * the top and comes straight down at its target.
	 */
	async function lift() {
		await api(mx('home'), { method: 'POST', body: JSON.stringify({ axes: [zAxis] }) });
	}
	/**
	 * `lift`: lift first, then a PLANNED move (XY at the top, straight down).
	 * `direct`: a straight line from where the tip is — only for the short
	 * vertical moves over a hole, never for travel.
	 */
	async function moveAbs(p: { x: number; y: number; z: number }, o: { lift?: boolean; direct?: boolean; speed?: number } = {}) {
		if (o.lift) await lift();
		await api(mx('move-to'), {
			method: 'POST',
			body: JSON.stringify({
				pipetteId,
				x: p.x,
				y: p.y,
				z: p.z,
				...(o.speed ? { speed: o.speed } : {}),
				forceDirect: !!o.direct
			})
		});
	}
	const adj = () => ({ x: tipAdjust?.x ?? 0, y: tipAdjust?.y ?? 0 });

	/** To a hole's tip-neutral rim + this tip's adjust, APPROACH_Z_MM above it — all the way up first, then straight down over it (the fill's frame). */
	async function moveToWellSafe(name: string) {
		if (!taught) throw new Error('Teach the first hole first.');
		const w = wellByName.get(name);
		if (!w) throw new Error(`Unknown hole ${name}`);
		const a = adj();
		await moveAbs({ x: w.x + a.x, y: w.y + a.y, z: w.z + APPROACH_Z_MM }, { lift: true });
	}
	const moveToSelectedHole = () =>
		act(async () => {
			if (selection.size !== 1) throw new Error('Select exactly one reference hole to move to');
			const name = [...selection][0];
			await moveToWellSafe(name);
			await refreshPosition();
			nominal = liveX !== null ? { x: liveX!, y: liveY!, z: liveZ!, hasTip } : null;
			refWell = name;
			msg = `At nominal of ${name}${hasTip ? (tipAdjust ? ' (tip on, probed)' : ' (tip on, NOT probed)') : ' (no tip)'}.`;
		});
	const captureOffset = () =>
		act(async () => {
			if (!nominal) throw new Error('Move to a hole first to set the nominal reference');
			if (nominal.hasTip !== hasTip) {
				const was = nominal.hasTip ? 'tip was on' : 'no tip';
				nominal = null;
				refWell = null;
				throw new Error(`Tip state changed since "Move to hole" (${was}, now ${hasTip ? 'tip on' : 'no tip'}). Move to the hole again.`);
			}
			await refreshPosition();
			if (liveX === null || liveY === null || liveZ === null) throw new Error('Could not read position');
			dx = +(liveX - nominal.x).toFixed(3);
			dy = +(liveY - nominal.y).toFixed(3);
			// Nominal was parked APPROACH_Z_MM above the rim: add it back so dz is the true rim delta.
			dz = +(liveZ - nominal.z + APPROACH_Z_MM).toFixed(3);
			msg = `Captured offset from ${refWell}: dx=${dx} dy=${dy} dz=${dz}.`;
		});

	// ── Tour / Fill motion (as the Studio; the stage protocol's heights) ───────
	let touring = $state(false);
	let tourIndex = $state(0);
	let tourWells = $state<string[]>([]);
	let tourPlaying = $state(false);
	function fillOrder(names: string[]): string[] {
		return names.slice().sort((a, b) => (wellByName.get(a)?.index ?? 0) - (wellByName.get(b)?.index ?? 0));
	}
	async function tourGoTo(i: number) {
		if (i < 0 || i >= tourWells.length) return;
		await act(async () => {
			const name = tourWells[i];
			await moveToWellSafe(name);
			tourIndex = i;
			selection = new Set([name]);
			refWell = name;
			msg = `Tour: ${i + 1}/${tourWells.length} — ${name}`;
		});
	}
	async function startTour() {
		if (!runId || !pipetteId) {
			errMsg = 'Open a maintenance run first';
			return;
		}
		tourWells = fillOrder(wells.map((w) => w.name));
		touring = true;
		await tourGoTo(0);
	}
	async function tourNext() {
		if (tourIndex < tourWells.length - 1) await tourGoTo(tourIndex + 1);
	}
	async function tourPrev() {
		if (tourIndex > 0) await tourGoTo(tourIndex - 1);
	}
	function tourStop() {
		touring = false;
		tourPlaying = false;
	}
	async function tourPlay() {
		tourPlaying = true;
		while (tourPlaying && tourIndex < tourWells.length - 1) {
			await tourGoTo(tourIndex + 1);
			if (!tourPlaying || errMsg) break;
			await new Promise((r) => setTimeout(r, 500));
		}
		tourPlaying = false;
	}
	let fillMatchProtocol = $state(true);
	let fillSpeed = $state(20);
	let fillDwellMs = $state(1000);
	let fillMotionRunning = $state(false);
	let fillPaused = $state(false);
	let fillStop = false;
	async function fillWaitIfPaused() {
		while (fillPaused && !fillStop) await new Promise((r) => setTimeout(r, 150));
	}
	async function fillMoveAbs(name: string, aboveRimMm: number, o: { forceDirect: boolean; lift?: boolean }) {
		const w = wellByName.get(name);
		if (!w) throw new Error(`Unknown hole ${name}`);
		const a = adj();
		await moveAbs({ x: w.x + a.x, y: w.y + a.y, z: w.z + aboveRimMm }, { lift: !!o.lift, direct: o.forceDirect, ...(fillMatchProtocol ? {} : { speed: fillSpeed }) });
	}
	async function runFillMotion() {
		if (!runId || !pipetteId) {
			errMsg = 'Open a maintenance run first';
			return;
		}
		if (!taught) {
			errMsg = 'Teach the first hole first';
			return;
		}
		const chosen = fillOrder([...selection].filter((n) => wellByName.has(n)));
		if (!chosen.length) {
			errMsg = 'Select the hole(s) you want to run the fill motion on';
			return;
		}
		clearMsg();
		fillMotionRunning = true;
		fillStop = false;
		fillPaused = false;
		busy = true;
		const dispenseAbove = -(depthMm ?? spec.depthDefault);
		try {
			for (let i = 0; i < chosen.length; i++) {
				await fillWaitIfPaused();
				if (fillStop) {
					msg = `Fill motion stopped — ${i}/${chosen.length} done`;
					break;
				}
				const name = chosen[i];
				selection = new Set([name]);
				refWell = name;
				msg = `Fill motion ${i + 1}/${chosen.length} — ${name}${fillMatchProtocol ? ' (protocol speed)' : ` @ ${fillSpeed} mm/s`}`;
				await fillMoveAbs(name, STAGE_PREJUMP_MM, { forceDirect: false, lift: true }); // all the way up, over, straight down to the pre-jump height
				await fillWaitIfPaused();
				if (fillStop) break;
				await fillMoveAbs(name, dispenseAbove, { forceDirect: true }); // dispense height
				await refreshPosition();
				await new Promise((r) => setTimeout(r, Math.max(0, fillDwellMs)));
				await fillWaitIfPaused();
				if (fillStop) break;
				await fillMoveAbs(name, STAGE_PREJUMP_MM, { forceDirect: true }); // retract to the pre-jump height
				await lift(); // all the way up before leaving the hole
			}
			if (!fillStop) msg = `Fill motion complete — ${chosen.length} hole(s)${depthMm === null ? ' at the protocol\'s default depth' : ''}`;
		} catch (e) {
			errMsg = e instanceof Error ? e.message : String(e);
		} finally {
			fillMotionRunning = false;
			fillPaused = false;
			busy = false;
			await refreshPosition();
		}
	}
	function pauseFillMotion() {
		fillPaused = true;
		msg = 'Fill motion paused.';
	}
	function resumeFillMotion() {
		fillPaused = false;
	}
	function stopFillMotion() {
		fillStop = true;
		fillPaused = false;
	}

	// ── Dry Fill All Holes (rebuilt 2026-11-06) ──────────────────────────────
	// The stage protocol's fill of one cart, step for step (L.dryFill.plan from
	// $lib/robot-arm/dry-fill-plan: tube, aspirate, settle, touch tip, every hole at
	// the dispense height, blow out), played in THIS page's Jog run on the tip
	// already on the pipette. No tip is picked up or dropped, so the same tip runs
	// it again or keeps jogging. Stop ends after the current step, all the way up.
	const dryPlan = $derived(L.dryFill?.plan ?? null);
	let dryRunning = $state(false);
	let dryPaused = $state(false);
	let dryStop = false;
	let dryStatus = $state<string | null>(null);
	let tubeLabware: { runId: string; labwareId: string; loadName: string } | null = null;
	/** Why Dry Fill cannot run now, or null. */
	const dryBlocked = $derived.by((): string | null => {
		if (!dryPlan) return L.dryFill?.why ?? 'Dry Fill is not available.';
		if (!taught) return 'Teach the first hole first.';
		if (!runId || !pipetteId) return 'Open a Jog run first.';
		if (!hasTip) return `Put a tip on first: Pick Up A ${pip} Tip And Calibrate.`;
		if (!tipAdjust) return 'Calibrate the tip first: the holes use its probe adjust.';
		return null;
	});
	/** One engine command in the Jog run (the shared mx.command verb, on the session's line). */
	async function mxCommand(commandType: string, params: Record<string, unknown>): Promise<void> {
		const args = { runId, commandType, params: { pipetteId, ...params }, timeoutMs: 60_000 };
		const res = robotSession
			? await robotSession.call('mx.command', args)
			: await fetch(`/api/opentrons-lab/robots/${robotId}/verb?verb=mx.command&runId=${encodeURIComponent(String(runId))}`, {
					method: 'POST',
					credentials: 'same-origin',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ commandType: args.commandType, params: args.params, timeoutMs: args.timeoutMs })
				});
		const body = await res.json().catch(() => null);
		if (!res.ok) throw new Error(body?.message ?? `${commandType}: HTTP ${res.status}`);
	}
	/** The tube rack, loaded once per Jog run and rack (slot 10, with this robot's arm-line rack offset, as a run loads it). */
	async function tubeLabwareId(): Promise<string> {
		const tube = L.dryFill!.tube;
		if (tubeLabware && tubeLabware.runId === runId && tubeLabware.loadName === tube.loadName) return tubeLabware.labwareId;
		const r = await api(mx('load-labware'), { method: 'POST', body: JSON.stringify({ loadName: tube.loadName, slot: tube.slot, rackLine: 'arm' }) });
		if (!r?.labwareId) throw new Error(`Could not load ${tube.loadName} in slot ${tube.slot}.`);
		tubeLabware = { runId: String(runId), labwareId: r.labwareId, loadName: tube.loadName };
		return r.labwareId;
	}
	function recordDryFill(event: 'start' | 'done' | 'stopped' | 'failed', detail = '') {
		const fd = new FormData();
		fd.set('event', event);
		fd.set('detail', detail);
		void fetch('?/dryFillRecord', { method: 'POST', body: fd, headers: { 'x-sveltekit-action': 'true' } }).catch(() => null);
	}
	async function runDryFill() {
		if (dryBlocked) {
			errMsg = dryBlocked;
			return;
		}
		if (locked) {
			errMsg = 'A wax-fill loop is running on this robot.';
			return;
		}
		const plan = dryPlan!;
		const tube = L.dryFill!.tube;
		clearMsg();
		dryRunning = true;
		dryPaused = false;
		dryStop = false;
		busy = true;
		recordDryFill('start', `run ${runId}, ${plan.batches.length} rows, tip adjust ${tipAdjust!.x}, ${tipAdjust!.y}`);
		let row = 0;
		let outcome: 'done' | 'stopped' | 'failed' = 'done';
		try {
			// The run must model the tip: one pushed on by hand is invisible to it, so
			// every hole move would put the tip end a whole tip length low. The plunger
			// prepare (all the way up, nothing moves but the plunger) refuses without one.
			await lift();
			try {
				await mxCommand('prepareToAspirate', {});
			} catch (e) {
				throw new Error(`The Jog run does not know a tip is on, so it will not move to the holes. Pick Up A ${pip} Tip And Calibrate first. (${e instanceof Error ? e.message : String(e)})`);
			}
			const labwareId = await tubeLabwareId();
			for (const step of plan.steps) {
				while (dryPaused && !dryStop) await sleep(150);
				if (dryStop) {
					outcome = 'stopped';
					break;
				}
				switch (step.op) {
					case 'lift':
						await lift();
						break;
					case 'tube':
						await api(mx('move-to-well'), { method: 'POST', body: JSON.stringify({ pipetteId, labwareId, wellName: step.well ?? tube.well, zOffsetMm: -step.belowRimMm }) });
						break;
					case 'prepare':
						await mxCommand('prepareToAspirate', {});
						break;
					case 'aspirate':
						row += 1;
						dryStatus = `Aspirate, ${plan.kind === 'reagent' ? 'Trip' : 'Row'} ${row} Of ${plan.batches.length}`;
						await mxCommand('aspirateInPlace', { volume: step.volume, flowRate: step.flowRate });
						break;
					case 'dispense':
						await mxCommand('dispenseInPlace', { volume: step.volume, flowRate: step.flowRate });
						break;
					case 'blowOut':
						dryStatus = `Blow Out, ${plan.kind === 'reagent' ? 'Trip' : 'Row'} ${row} Of ${plan.batches.length}`;
						await mxCommand('blowOutInPlace', { flowRate: step.flowRate });
						break;
					case 'touchTip':
						await mxCommand('touchTip', { labwareId, wellName: step.well ?? tube.well, wellLocation: { origin: 'top', offset: { x: 0, y: 0, z: -step.belowRimMm } }, radius: step.radius, speed: step.speed });
						break;
					case 'delay':
						await sleep(step.seconds * 1000);
						break;
					case 'hole': {
						const w = wellByName.get(step.name);
						if (!w) throw new Error(`Unknown hole ${step.name}`);
						const a = adj();
						const z = step.at === 'prejump' ? w.z + STAGE_PREJUMP_MM : dispenseZ(w.z, depthMm ?? spec.depthDefault);
						if (step.at === 'dispense') {
							selection = new Set([step.name]);
							refWell = step.name;
							dryStatus = `Hole ${step.name}`;
						}
						await moveAbs({ x: w.x + a.x, y: w.y + a.y, z }, { direct: !step.planned });
						break;
					}
				}
			}
			if (outcome === 'stopped') {
				await lift();
				msg = 'Dry Fill stopped. The tip is still on.';
			} else msg = `Dry Fill Complete: All 12 ${spec.wells}. The Tip Is Still On.`;
		} catch (e) {
			outcome = 'failed';
			errMsg = `Dry Fill: ${e instanceof Error ? e.message : String(e)}`;
			await lift().catch(() => null);
		} finally {
			recordDryFill(outcome, outcome === 'failed' ? (errMsg ?? '') : '');
			dryRunning = false;
			dryPaused = false;
			dryStatus = null;
			busy = false;
			await refreshPosition();
		}
	}

	// ── OT-2 robot bar (the Run page's, 2026-11-06) ──────────────────────────
	// The same bar as on Wax Fill → Run: robot menu, bridge health (polled every
	// 10 s), Lights, Recover. No Stage Calibration link:
	// this is that page. Home and the robot menu wait while this page's Jog run
	// (a Dry Fill plays in it) or a loop holds the robot; Recover ends all of them.
	let robotMenuOpen = $state(false);
	let switchingRobot = $state(false);
	let health = $state<RobotHealth | null>(data.health);
	$effect(() => {
		health = data.health;
	});
	let robotBusy = $state<'restart' | 'reset' | 'lights' | null>(null);
	let robotMsg = $state<{ text: string; level: 'info' | 'warn' | 'error' } | null>(null);
	let lightsOn = $state<boolean | null>(null);
	const robotHeld = $derived(!!runId || locked);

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
	 * Recover, as on the Run page: any running loop ends now, a Dry Fill stops, the
	 * OT-2 force-reset aborts its run and clears any maintenance run (this page's
	 * Jog run included), then the robot server is restarted only when it needs it
	 * (hung, or force-reset could not reach it). Shift-click forces the restart.
	 */
	async function recover(forceRestart: boolean) {
		if (!robotId || robotBusy) return;
		const willRestart = forceRestart || health?.status === 'hung';
		const lines = [
			`Recover ${robotName}?`,
			'',
			"This ENDS any loop or Dry Fill on this robot, ABORTS its active run, closes this page's Jog run and clears its run state. Carts are left as-is.",
			willRestart
				? 'The robot server will also be restarted (it boots for 2–3 min).'
				: 'If the robot server turns out to be hung or unreachable, it will also be restarted (2–3 min boot).'
		];
		if (!confirm(lines.join('\n'))) return;
		robotBusy = 'reset';
		robotMsg = null;
		dryStop = true;
		const notes: string[] = [];
		let reachable = true;
		try {
			try {
				const fd = new FormData();
				const res = await fetch('?/recoverArm', { method: 'POST', body: fd, headers: { 'x-sveltekit-action': 'true' } });
				const result = deserialize(await res.text());
				if (result.type === 'failure') throw new Error((result.data as any)?.error ?? 'Action failed');
			} catch (e) {
				notes.push(`Run reset failed: ${e instanceof Error ? e.message : String(e)}`);
			}
			try {
				const res = await fetch(`/api/opentrons-lab/robots/${robotId}/force-reset`, { method: 'POST', credentials: 'same-origin' });
				const body = await res.json().catch(() => ({}));
				notes.push(res.ok ? (body.message ?? 'Reset to idle.') : (body.message ?? body.error ?? 'Reset failed.'));
				if (body?.robotReachable === false) reachable = false;
			} catch {
				notes.push('Reset request failed — check the bridge.');
			}
			// Force-reset deletes the robot's maintenance run; forget this page's Jog run.
			runId = pipetteId = pipetteMount = pipetteName = null;
			liveX = liveY = liveZ = null;
			hasTip = false;
			tipAdjust = null;
			if (willRestart || !reachable) {
				if (health?.status === 'offline' && !forceRestart) {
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

	const ctl = 'rounded border px-2.5 py-1 text-[length:var(--cal-stage-header-button-small)] font-medium transition-colors disabled:opacity-50';

	// ── Tip: pick up, probe on the calibrator, swap, drop; fixture teach ─────
	let hasTip = $state(false);
	let tipAdjust = $state<{ x: number; y: number } | null>(null);
	/** Which calibrate button is running: with a fresh pick-up, or on the tip already on. */
	let calibrating = $state<'pickUp' | 'noPickUp' | null>(null);
	let tipWell = $state<string>('A1');
	const tiprack = $derived(L.teach?.tiprackLoadName ?? 'cosmasanddamian_96_tiprack_20ul');
	const CAL_Z_MIN = 5,
		CAL_Z_MAX = 200;
	const CAL_AT_TOLERANCE_MM = 3;
	// The daemon ALWAYS probes at Probe Z (the fill's z_cal), never at the jogged Z: a tip
	// sitting lower than Probe Z is lifted to it first and then walks in the air above
	// the prongs (2026-11-05). Hence: From Live sets Probe Z from the jogged depth,
	// Approach Z this much above it, and Calibrate Tip refuses a tip below Probe Z.
	const CAL_APPROACH_CLEARANCE_MM = 5;
	const CAL_PROBE_Z_SLACK_MM = 0.3;
	let calX = $state(L.teach?.calibrator?.x ?? 125.181);
	let calY = $state(L.teach?.calibrator?.y ?? 173.247);
	let calZ = $state(L.teach?.calibrator?.approachZ ?? 38.5);
	let probeZ = $state(L.teach?.calibrator?.probeZ ?? 34.491);
	let maxAdjust = $state<number | ''>(L.teach?.calibrator?.maxTipAdjust ?? '');
	$effect(() => {
		const c = L.teach?.calibrator;
		if (c) {
			calX = c.x;
			calY = c.y;
			calZ = c.approachZ;
			probeZ = c.probeZ;
			maxAdjust = c.maxTipAdjust ?? '';
		}
	});
	function atCalibratorNow(): boolean {
		return liveX !== null && liveY !== null && Math.hypot(liveX - calX, liveY - calY) <= CAL_AT_TOLERANCE_MM;
	}
	function checkedZ(v: number, label: string): number | null {
		if (!Number.isFinite(v) || v < CAL_Z_MIN || v > CAL_Z_MAX) {
			errMsg = `${label} must be a number between ${CAL_Z_MIN} and ${CAL_Z_MAX} mm (got ${Number.isFinite(v) ? v : 'blank'})`;
			return null;
		}
		return v;
	}
	/**
	 * Eject over the trash. `unknownTip`: this page does not know of a tip, but one
	 * may be on from an earlier run, so home everything first and stop higher.
	 */
	async function doDropTip(unknownTip = false): Promise<boolean> {
		if (unknownTip) await api(mx('home'), { method: 'POST', body: JSON.stringify({}) });
		else await lift(); // the trash move then travels at the top
		const r = await apiRaw(mx('drop-tip'), { method: 'POST', body: JSON.stringify({ pipetteId, unknownTip }) });
		if (!r.ok) throw new Error(r.body?.message || `HTTP ${r.status}`);
		return !!r.body?.dropped;
	}
	async function doPickUp(allowRecover: boolean) {
		await lift(); // the pick-up's own move then travels at the top
		const r = await apiRaw(mx('pick-up-tip'), { method: 'POST', body: JSON.stringify({ pipetteId, tiprackLoadName: tiprack, slot: '11', tipWell, rackLine: 'arm' }) });
		if (r.ok) {
			if (r.body?.nextTipWell) tipWell = r.body.nextTipWell;
			return;
		}
		if (r.status === 409 && r.body?.code === 'TIP_ALREADY_ATTACHED' && allowRecover) {
			msg = 'The run still had a tip modelled — dropping it in the trash first…';
			await doDropTip();
			return doPickUp(false);
		}
		throw new Error(r.body?.message || (typeof r.body === 'string' ? r.body : `HTTP ${r.status}`));
	}
	async function doPickUpTip(): Promise<void> {
		await doPickUp(true);
		hasTip = true;
		tipAdjust = null;
		nominal = null;
		refWell = null;
		await refreshPosition();
	}
	async function doGoToCalibrator(z: number): Promise<void> {
		await moveAbs({ x: calX, y: calY, z }, { lift: true });
		await refreshPosition();
	}
	/**
	 * `pickUp` true: always probe a FRESH tip — a tip already on is dropped first.
	 * `pickUp` false: probe the tip already on the pipette, never picking one up.
	 */
	async function calibrateTip(pickUp = true) {
		const approachZNow = checkedZ(calZ, 'Approach Z');
		if (approachZNow === null) return;
		const probeZNow = checkedZ(probeZ, 'Probe Z');
		if (probeZNow === null) return;
		if (probeZNow > approachZNow) {
			errMsg = `Probe Z (${probeZNow}) is above Approach Z (${approachZNow}) — the tip parks at Approach Z and descends to Probe Z.`;
			return;
		}
		if (pipetteMount !== 'left' && pipetteMount !== 'right') {
			errMsg = 'The run reported no pipette mount — reopen it.';
			return;
		}
		calibrating = pickUp ? 'pickUp' : 'noPickUp';
		await act(async () => {
			let pickedUpNow = false;
			if (pickUp) {
				if (hasTip) {
					msg = 'Dropping the current tip in the trash…';
					await doDropTip();
					hasTip = false;
					tipAdjust = null;
				}
				msg = `Picking up a ${pip} tip (${tiprack} ${tipWell})…`;
				await doPickUpTip();
				pickedUpNow = true;
			}
			await refreshPosition();
			if (!pickedUpNow && atCalibratorNow()) {
				if (liveZ !== null && liveZ < probeZNow - CAL_PROBE_Z_SLACK_MM)
					throw new Error(
						`The tip is ${(probeZNow - liveZ).toFixed(2)} mm BELOW Probe Z (${probeZNow}). The probe always runs at Probe Z, so it would lift off the prongs and miss them. Press From Live to make this depth the Probe Z, or jog up to Probe Z first.`
					);
				msg = `Already on the calibrator — probing at Probe Z ${probeZNow} from the jogged X/Y…`;
			} else {
				msg = `Moving to the tip calibrator (${calX}, ${calY}, ${approachZNow})…`;
				await doGoToCalibrator(approachZNow);
			}
			msg = 'Calibrating tip on the fixture…';
			const res = await api('/api/scanner/calibrate-tip', {
				method: 'POST',
				body: JSON.stringify({ robotId, mount: pipetteMount, tipProfile, tipWell, runId, pipetteId, calibrator: { x: calX, y: calY, z: probeZNow } })
			});
			if (res?.adjust && typeof res.adjust.x === 'number') {
				tipAdjust = { x: res.adjust.x, y: res.adjust.y };
				hasTip = true; // the probe only trips on a tip, so one is on
				nominal = null;
				refWell = null;
				await refreshPosition();
				msg = `Tip calibrated: adjust x=${tipAdjust.x} y=${tipAdjust.y}.`;
			} else {
				throw new Error((typeof res?.error === 'string' && res.error) || 'Calibration returned no adjust');
			}
		});
		calibrating = null;
	}
	// A tip already on is dropped FIRST, so the pipette never goes down into the rack with one on.
	const pickUpTipAction = () =>
		act(async () => {
			if (hasTip) {
				await doDropTip();
				hasTip = false;
				tipAdjust = null;
			}
			await doPickUpTip();
			msg = `Tip on (no probe) — next fresh ${tipWell}.`;
		});
	const swapTipAction = () =>
		act(async () => {
			const dropped = await doDropTip();
			hasTip = false;
			tipAdjust = null;
			nominal = null;
			refWell = null;
			await doPickUpTip();
			msg = `${dropped ? 'Dropped the old tip and picked' : 'Picked'} a fresh tip (not probed).`;
		});
	// Drop Tip is never grayed out: it is how a tip left by an earlier run comes off,
	// so it opens a run when none is open and does not depend on hasTip. The robot's
	// own run state decides if it may move, so a stale loop lock cannot block it.
	async function dropTipAction() {
		if (busy || connecting) {
			errMsg = 'Robot Is Busy. Press Drop Tip When This Move Finishes.';
			return;
		}
		if (!robotId) {
			errMsg = 'Pick A Robot.';
			return;
		}
		busy = true;
		try {
			if (!runId) {
				if (!pickersReady) {
					errMsg = 'Pick A Pipette Size And A Pipette Mount.';
					return;
				}
				const opened = await startMaintenance({ keepProtocolRun: true });
				if (opened === 'protocolRun') {
					if (!confirm('Drop Tip Will Stop The Protocol Run Waiting On This Robot. Continue?')) {
						msg = 'Tip Not Dropped.';
						return;
					}
					await startMaintenance();
				}
				if (!runId) return;
			}
			if (!pipetteId) {
				errMsg = 'No Pipette Loaded In This Run. Close The Run And Press Drop Tip Again.';
				return;
			}
			clearMsg();
			const knownTip = hasTip;
			msg = knownTip ? 'Dropping The Tip In The Trash…' : 'Homing, Then Ejecting Over The Trash…';
			await doDropTip(!knownTip);
			hasTip = false;
			tipAdjust = null;
			nominal = null;
			refWell = null;
			await refreshPosition();
			msg = knownTip ? 'Tip Dropped In The Trash.' : 'Ejected Over The Trash.';
		} catch (e) {
			msg = null;
			errMsg = e instanceof Error ? e.message : String(e);
		} finally {
			busy = false;
		}
	}
	const goToCalibrator = () =>
		act(async () => {
			const z = checkedZ(calZ, 'Approach Z');
			if (z === null) throw new Error(errMsg ?? 'Approach Z');
			await doGoToCalibrator(z);
			msg = `At the tip-calibrator approach point (${calX}, ${calY}, ${z}).`;
		});
	function captureCalibratorFromLive() {
		if (liveX === null || liveY === null || liveZ === null) {
			errMsg = 'No live position';
			return;
		}
		calX = +liveX.toFixed(3);
		calY = +liveY.toFixed(3);
		// The depth you jogged the tip to between the prongs IS the touch-off depth the
		// probe (and the fill) will use; the approach point parks a clearance above it.
		probeZ = +liveZ.toFixed(3);
		calZ = +(liveZ + CAL_APPROACH_CLEARANCE_MM).toFixed(3);
		msg = `Calibrator set from live: probe at (${calX}, ${calY}) Z ${probeZ}, approach Z ${calZ} (+${CAL_APPROACH_CLEARANCE_MM} mm); not saved yet.`;
	}
	async function saveCalibratorPosition() {
		if (checkedZ(calZ, 'Approach Z') === null || checkedZ(probeZ, 'Probe Z') === null) return;
		if (probeZ > calZ) {
			errMsg = `Probe Z (${probeZ}) is above Approach Z (${calZ}) — the tip parks at Approach Z and descends to Probe Z.`;
			return;
		}
		const r = await postAction('saveCalibrator', { x: String(calX), y: String(calY), z: String(calZ), probeZ: String(probeZ), tipProfile, maxTipAdjust: maxAdjust === '' ? '' : String(maxAdjust) });
		if (r) msg = r.success;
	}

	// ── The stage's own teach points ─────────────────────────────────────────
	let testScanInFlight = $state(false);
	let testScanError = $state<string | null>(null);
	let testScanLatest = $state<string | null>(null);
	const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
	async function fireTestScan() {
		testScanError = null;
		testScanLatest = null;
		testScanInFlight = true;
		try {
			const res = await api('/api/scanner/trigger', { method: 'POST', body: JSON.stringify({ deviceId: data.scannerDeviceId, source: 'test', contextRef: 'arm-stage-calibration' }) });
			const triggerId = res?.triggerId;
			const started = Date.now();
			while (Date.now() - started < 15000) {
				await sleep(400);
				const url = new URL('/api/scanner/events', window.location.origin);
				url.searchParams.set('deviceId', data.scannerDeviceId);
				url.searchParams.set('limit', '20');
				const r = await fetch(url, { credentials: 'same-origin' });
				if (!r.ok) continue;
				const evs: any[] = (await r.json())?.events ?? [];
				const match = evs.find((e) => e?.metadata?.triggerId === triggerId);
				if (match) {
					if (match.eventType === 'scan' && match.barcode) testScanLatest = match.barcode;
					else testScanError = match.errorMessage || 'scanner returned error';
					return;
				}
			}
			testScanError = 'Timed out waiting for the scanner (15 s).';
		} catch (e) {
			testScanError = e instanceof Error ? e.message : String(e);
		} finally {
			testScanInFlight = false;
		}
	}
	async function readLive() {
		await refreshPosition();
		if (liveX === null || liveY === null || liveZ === null) throw new Error('Could not read the position from the robot.');
		return { x: liveX, y: liveY, z: liveZ };
	}
	const saveScanPosition = () =>
		act(async () => {
			if (hasTip) throw new Error('Drop the tip before saving the scan position.');
			const p = await readLive();
			const r = await postAction('saveScanPosition', { x: String(p.x), y: String(p.y), z: String(p.z), pipetteMount: pipetteMount ?? '', pipetteName: pipetteName ?? '', ...(testScanLatest ? { testScanBarcode: testScanLatest } : {}) });
			if (r) msg = r.success;
		});
	const saveFirstHole = () =>
		act(async () => {
			if (!hasTip || !tipAdjust) throw new Error('Calibrate the tip first.');
			const p = await readLive();
			const r = await postAction('saveCartLocation', {
				x: String(p.x),
				y: String(p.y),
				z: String(p.z),
				pipetteMount: pipetteMount ?? '',
				pipetteName: pipetteName ?? '',
				hasTip: 'true',
				adjustX: String(tipAdjust.x),
				adjustY: String(tipAdjust.y),
				tipWell
			});
			if (r) {
				msg = r.success;
				nominal = null;
				refWell = null;
			}
		});
	const goToDispenseHeight = () =>
		act(async () => {
			if (!rim) throw new Error('Teach the first hole first.');
			if (!hasTip) throw new Error('Pick up a tip first.');
			const a = adj();
			await moveAbs({ x: rim.x + a.x, y: rim.y + a.y, z: rim.z + STAGE_PREJUMP_MM }, { lift: true });
			await moveAbs({ x: rim.x + a.x, y: rim.y + a.y, z: dispenseZ(rim.z, depthMm ?? spec.depthDefault) }, { direct: true });
			msg = depthMm === null ? `At the protocol's default (${Math.abs(spec.depthDefault)} mm above the rim).` : `At the taught dispense height (${Math.abs(depthMm)} mm ${depthMm >= 0 ? 'below' : 'above'} the rim).`;
			await refreshPosition();
		});
	const liveDepth = $derived(rim && liveZ !== null ? depthFromLive(rim.z, liveZ) : null);
	const liveDepthOk = $derived(liveDepth !== null && liveDepth >= spec.depthLimits.min && liveDepth <= spec.depthLimits.max);
	const saveDispenseDepth = () =>
		act(async () => {
			if (!rim) throw new Error('Teach the first hole first.');
			if (!hasTip) throw new Error('Pick up a tip first.');
			const p = await readLive();
			const r = await postAction('saveDispenseDepth', { z: String(p.z), hasTip: 'true' });
			if (r) msg = r.success;
		});
	let rotationDeg = $state<number>(L.calibration?.stageRotationDeg ?? STAGE_ROTATION_DEFAULT_DEG);
	$effect(() => {
		rotationDeg = L.calibration?.stageRotationDeg ?? STAGE_ROTATION_DEFAULT_DEG;
	});
	async function saveGeometry() {
		const r = await postAction('saveStageGeometry', { rotationDeg: String(rotationDeg) });
		if (r) msg = r.success;
	}
	/** Turn the whole cart a quarter turn about the taught first hole and save — the plane redraws from the result. */
	async function rotateCart(deltaDeg: number) {
		const next = (((rotation + deltaDeg) % 360) + 360) % 360;
		rotationDeg = next;
		const r = await postAction('saveStageGeometry', { rotationDeg: String(next) });
		if (r) msg = `Cart rotated to ${next}° — ${facing}.`;
	}

	const fmt3 = (n: number) => n.toFixed(2);
	const when = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : '');
	const pad = 'rounded border border-[var(--color-tron-border)] py-2 text-[length:var(--cal-stage-header-button)] hover:border-[var(--color-tron-cyan)] disabled:opacity-40';
</script>

<svelte:window onkeydown={onWindowKeydown} />

<div class="mx-auto max-w-[1400px] space-y-3 overflow-x-clip">
	<div class="flex flex-wrap items-center justify-between gap-2">
		<h1 class="text-[length:var(--cal-stage-header-heading)] font-semibold" style="color: var(--color-tron-cyan)">Stage</h1>
		<a href={WAX_FILL_HREF} class="rounded border border-[var(--color-tron-cyan)]/50 bg-[var(--color-tron-cyan)]/10 px-2.5 py-1 text-[length:var(--cal-stage-header-button)] font-medium text-[var(--color-tron-cyan)] transition-colors hover:bg-[var(--color-tron-cyan)]/20">Wax Fill →</a>
	</div>

	<!-- The OT-2 robot bar, as on Wax Fill → Run: health, robot menu, Lights, Recover. -->
	<div class="rounded border px-3 py-2 text-[length:var(--cal-stage-header-text)] {health?.status === 'hung' ? 'border-red-500/50 bg-red-900/10' : 'border-[var(--color-tron-border)] bg-black/30'}" aria-label="Robot controls">
		<div class="flex flex-wrap items-center justify-between gap-2">
			<div class="flex min-w-0 items-center gap-2">
				<span class="h-2.5 w-2.5 shrink-0 rounded-full {healthDot(health?.status)}" title={health ? `${health.label}: ${health.detail}` : 'No health data'}></span>
				<div class="relative" onfocusout={(e) => { if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node | null)) robotMenuOpen = false; }}>
					<button type="button" onclick={() => (robotMenuOpen = !robotMenuOpen)} disabled={robotHeld || switchingRobot}
						title={locked ? 'Not while a run is on' : runId ? 'Close the Jog run to switch robots' : 'Switch Robot'} aria-haspopup="menu" aria-expanded={robotMenuOpen}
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
									class="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-[length:var(--cal-stage-header-button)] hover:bg-[var(--color-tron-bg-tertiary)] {r._id === robotId ? 'text-[var(--color-tron-cyan)]' : ''}"
									style={r._id === robotId ? '' : 'color: var(--color-tron-text)'}>
									<span class="w-3 shrink-0">{r._id === robotId ? '•' : ''}</span>
									<span class="truncate">{r.name}</span>
								</button>
							{/each}
						</form>
					{/if}
				</div>
				{#if robotId}
					<span class="truncate {healthText(health?.status)}" title={health?.detail ?? ''}>
						{health?.label ?? 'No Health Data'}
					</span>
				{/if}
				<!-- The arm Pi's cable link to this OT-2 (2026-11-06). -->
				<ArmLinkChip link={data.link} />
			</div>
			<div class="flex flex-wrap items-center gap-1">
				<button type="button" onclick={toggleLights} disabled={!robotId || robotBusy !== null} title="Toggle the rail lights"
					class="{ctl} {lightsOn ? 'border-[var(--color-tron-cyan)]/60 bg-[var(--color-tron-cyan)]/10 text-[var(--color-tron-cyan)]' : 'border-[var(--color-tron-border)] text-[var(--color-tron-text-secondary)] hover:border-[var(--color-tron-cyan)] hover:text-[var(--color-tron-text)]'}">
					{lightsOn === null ? 'Lights' : lightsOn ? 'Lights On' : 'Lights Off'}
				</button>
				<button type="button" onclick={(e) => void recover(e.shiftKey)} disabled={!robotId || robotBusy !== null}
					title="Ends any loop or Dry Fill, aborts any stale run and forces this robot back to idle; restarts the robot server only if it is hung or unreachable (shift-click: always restart)"
					class="{ctl} {health?.status === 'hung' ? 'border-red-500/60 bg-red-900/30 text-red-200 hover:bg-red-900/50' : 'border-red-500/40 bg-red-900/15 text-red-300 hover:bg-red-900/30'}">
					{robotBusy === 'restart' ? 'Restarting…' : robotBusy === 'reset' ? 'Recovering…' : 'Recover'}
				</button>
			</div>
		</div>
		{#if robotMsg}
			<p class="mt-1.5 text-[length:var(--cal-stage-header-message-small)] {robotMsg.level === 'error' ? 'text-red-300' : robotMsg.level === 'warn' ? 'text-amber-300' : ''}" style={robotMsg.level === 'info' ? 'color: var(--color-tron-text-secondary)' : ''}>{robotMsg.text}</p>
		{/if}
	</div>

	<!-- Pickers -->
	<div class="flex flex-wrap items-end gap-3 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] p-3">
		<div class="text-[length:var(--cal-stage-header-text)]" style="color: var(--color-tron-text-secondary)">Labware
			<div class="mt-1 flex overflow-hidden rounded border border-[var(--color-tron-border)] text-[length:var(--cal-stage-header-text-small)]">
				<span class="bg-[var(--color-tron-cyan)]/20 px-2.5 py-1.5 text-[var(--color-tron-cyan)]" title="One Gen7 cartridge on the arm's elevated stage">Cartridge On Stage</span>
				<a href={armRackHref('tube-rack')} class="px-2.5 py-1.5 transition-colors hover:bg-white/5 hover:text-[var(--color-tron-cyan)]">Tube Rack</a>
				<a href={armRackHref('tip-rack')} class="px-2.5 py-1.5 transition-colors hover:bg-white/5 hover:text-[var(--color-tron-cyan)]">Tip Rack</a>
			</div>
		</div>
		<div class="text-[length:var(--cal-stage-header-text)]" style="color: var(--color-tron-text-secondary)">Robot
			<div class="mt-1 rounded border border-[var(--color-tron-border)] bg-black/30 px-2 py-1.5 text-[length:var(--cal-stage-header-text)]" style="color: var(--color-tron-text)">{robotName}</div>
			{#if robotId}<span class="mt-1 block"><TransportPill state={robotConn} onRetry={() => void robotSession?.retryDirect()} /></span>{/if}
		</div>
		<div class="text-[length:var(--cal-stage-header-text)]" style="color: var(--color-tron-text-secondary)">Pipette Mount
			<div class="mt-1 flex overflow-hidden rounded border {desiredMount ? 'border-[var(--color-tron-border)]' : 'border-amber-500/50'} text-[length:var(--cal-stage-header-text-small)]">
				{#each [['left', 'Left'], ['right', 'Right']] as [m, lbl] (m)}
					<button type="button" disabled={!!runId} onclick={() => { desiredMount = m as 'left' | 'right'; zAxis = m === 'right' ? 'rightZ' : 'leftZ'; }}
						class="px-2.5 py-1.5 transition-colors disabled:opacity-50 {desiredMount === m ? 'bg-[var(--color-tron-cyan)]/20 text-[var(--color-tron-cyan)]' : 'text-[var(--color-tron-text-secondary)] hover:bg-white/5'}">{lbl}</button>
				{/each}
			</div>
		</div>
		<div class="text-[length:var(--cal-stage-header-text)]" style="color: var(--color-tron-text-secondary)">Pipette Size
			<div class="mt-1 flex overflow-hidden rounded border {size ? 'border-[var(--color-tron-border)]' : 'border-amber-500/50'} text-[length:var(--cal-stage-header-text-small)]">
				{#each ['p20', 'p300'] as const as s (s)}
					<button type="button" disabled={!!runId || updatingProtocol} onclick={() => void pickSize(s)}
						class="px-2.5 py-1.5 transition-colors disabled:opacity-50 {size === s ? 'bg-[var(--color-tron-cyan)]/20 text-[var(--color-tron-cyan)]' : 'text-[var(--color-tron-text-secondary)] hover:bg-white/5'}">{s}</button>
				{/each}
			</div>
			{#if updatingProtocol}<span class="mt-1 block text-[length:var(--cal-stage-header-message)] text-amber-300">Updating Protocol…</span>{/if}
		</div>
		<div class="text-[length:var(--cal-stage-header-text)]" style="color: var(--color-tron-text-secondary)">Tip
			<div class="mt-1 rounded border px-2 py-1.5 text-[length:var(--cal-stage-header-message)] border-[var(--color-tron-border)] bg-black/30" style="color: var(--color-tron-text)">
				{#if size}<span class="font-semibold">{pip}</span> · {tipUl} µL Rack · Slot 11{:else}—{/if}
			</div>
		</div>
		<div class="text-[length:var(--cal-stage-header-text)]" style="color: var(--color-tron-text-secondary)">
			12 {line === 'reagent' ? 'reagent wells' : 'wax holes'} · 6 × 9 mm lattice · rotation {rotation}° ({facing}) ·
			{#if calibration?.cartLocationDerived}<span class="text-amber-300">first well placed from the first wax hole</span> ·{/if}
			{#if taught}first {line === 'reagent' ? 'well' : 'hole'} <span class="font-mono">({fmt3(rim!.x)}, {fmt3(rim!.y)}, {fmt3(rim!.z)})</span>{:else}<span class="text-amber-300">first hole not taught</span>{/if}
		</div>
		{#if locked}<div class="text-[length:var(--cal-stage-header-message)] text-amber-300">A wax-fill loop is running on this robot; motion is locked.</div>{/if}
	</div>

	{#if !robotId}
		<div class="rounded border border-amber-500/40 bg-amber-900/15 p-3 text-[length:var(--cal-stage-header-message)] text-amber-200">No OT-2 chosen: <a href={WAX_FILL_HREF} class="underline">Wax Fill → Setup</a></div>
	{/if}
	{#if form?.error}<div class="rounded border border-red-500/40 bg-red-900/20 p-2 text-[length:var(--cal-stage-header-message)] text-red-300">{form.error}</div>{/if}
	{#if errMsg}<div class="rounded border border-red-500/40 bg-red-900/20 p-2 text-[length:var(--cal-stage-header-message)] text-red-300">{errMsg}</div>{/if}
	{#if msg}<div class="rounded border border-green-500/30 bg-green-900/15 p-2 text-[length:var(--cal-stage-header-message)] text-green-300">{msg}</div>{/if}

	<div class="grid grid-cols-1 gap-3 lg:grid-cols-[minmax(0,1fr)_340px]">
		<!-- Canvas (left) -->
		<section class="flex min-w-0 flex-col rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] p-3">
			<div class="mb-2 flex flex-wrap items-center justify-between gap-2">
				<div class="flex flex-wrap items-center gap-3">
					<h2 class="text-[length:var(--cal-stage-cartridge-selected-heading)] font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">Cartridge — {selCount} Selected</h2>
					<span class="font-mono text-[length:var(--cal-stage-cartridge-selected-value)]" style="color: var(--color-tron-cyan)" title="Cursor position in deck mm; z is the nearest hole's rim">
						{#if hover}x {hover.x.toFixed(2)}  y {hover.y.toFixed(2)}{#if hoverNearest}  ·  {hoverNearest.well.name} z {hoverNearest.well.z.toFixed(2)} ({hoverNearest.dist.toFixed(1)}mm){/if}{:else}<span style="color: var(--color-tron-text-secondary)">Hover For Coords</span>{/if}
					</span>
				</div>
				<div class="flex flex-wrap items-center gap-2 text-[length:var(--cal-stage-cartridge-selected-text)]" style="color: var(--color-tron-text-secondary)">
					<label>Zoom <input type="range" min="0.6" max="4" step="0.2" bind:value={zoom} /> {zoom.toFixed(1)}×</label>
					<button type="button" onclick={() => (zoom = 1)} class="rounded border border-[var(--color-tron-border)] px-2 py-1 hover:border-[var(--color-tron-cyan)]" style="color: var(--color-tron-text)">Fit</button>
					<span class="ml-2 inline-flex overflow-hidden rounded border border-[var(--color-tron-cyan)]/50" title="Turn the whole cart a quarter turn about the taught first hole and save it (the stage protocol reads the rotation at run start)">
						<button type="button" onclick={() => void rotateCart(-90)} disabled={busy || locked} class="px-2 py-1 text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/10 disabled:opacity-40">⟲ Rotate Cart</button>
						<span class="border-x border-[var(--color-tron-cyan)]/50 bg-[var(--color-tron-cyan)]/10 px-2 py-1 font-mono text-[var(--color-tron-cyan)]">{rotation}°</span>
						<button type="button" onclick={() => void rotateCart(90)} disabled={busy || locked} class="px-2 py-1 text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/10 disabled:opacity-40">Rotate Cart ⟳</button>
					</span>
					<button type="button" onclick={() => (showGrid = !showGrid)} class="rounded border px-2 py-1 {showGrid ? 'border-[var(--color-tron-cyan)]/60 text-[var(--color-tron-cyan)]' : 'border-[var(--color-tron-border)]'}" style={showGrid ? '' : 'color: var(--color-tron-text)'} title="Reference grid (0.25mm fine · 1mm · 10mm bold)">Grid{showGrid ? ' ✓' : ''}</button>
					<button type="button" onclick={() => (showRigid = !showRigid)} class="rounded border px-2 py-1 {showRigid ? 'border-[var(--color-tron-cyan)]/60 text-[var(--color-tron-cyan)]' : 'border-[var(--color-tron-border)]'}" style={showRigid ? '' : 'color: var(--color-tron-text)'} title="Show where the rigid lattice puts each corrected hole">Lattice{showRigid ? ' ✓' : ''}</button>
					<button type="button" onclick={selectAll} class="rounded border border-[var(--color-tron-border)] px-2 py-1 hover:border-[var(--color-tron-cyan)]" style="color: var(--color-tron-text)">Select All</button>
					<button type="button" onclick={() => (deselectMode = !deselectMode)} class="rounded border px-2 py-1 {deselectMode ? 'border-amber-500/60 bg-amber-900/20 text-amber-300' : 'border-[var(--color-tron-border)] hover:border-[var(--color-tron-cyan)]'}" style={deselectMode ? '' : 'color: var(--color-tron-text)'} title="When on, box-drag/click removes holes from the selection">Deselect{deselectMode ? ' ✓' : ''}</button>
					<button type="button" onclick={deselectAll} title="Deselect everything (or press Esc anywhere)" class="rounded border border-[var(--color-tron-border)] px-2 py-1 hover:border-[var(--color-tron-cyan)]" style="color: var(--color-tron-text)">Clear (Esc)</button>
				</div>
			</div>
			<div class="min-h-0 flex-1 overflow-auto rounded border border-[var(--color-tron-border)] bg-black/40" style="display: flex; align-items: stretch; justify-content: safe center;">
				<div style={`min-height: calc(min(56vh, 480px) * ${zoom}); flex: 0 0 auto;`}>
					<svg
						bind:this={svgEl}
						height="100%"
						viewBox={`${bounds.x0} 0 ${bounds.x1 - bounds.x0} ${bounds.y1 - bounds.y0}`}
						preserveAspectRatio="xMidYMid meet"
						onpointerdown={onCanvasPointerDown}
						onpointermove={onCanvasPointerMove}
						onpointerup={onCanvasPointerUp}
						onpointerleave={() => (hover = null)}
						style="display:block; width:auto; touch-action:none; cursor: crosshair;"
					>
						<defs>
							<pattern id="sgrid-025mm" x={bounds.x0} y="0" width="0.25" height="0.25" patternUnits="userSpaceOnUse">
								<path d="M 0.25 0 L 0 0 0 0.25" fill="none" stroke="rgba(130,180,220,0.22)" stroke-width="0.02" />
							</pattern>
							<pattern id="sgrid-1mm" x={bounds.x0} y="0" width="1" height="1" patternUnits="userSpaceOnUse">
								<rect width="1" height="1" fill="url(#sgrid-025mm)" />
								<path d="M 1 0 L 0 0 0 1" fill="none" stroke="rgba(130,180,220,0.40)" stroke-width="0.05" />
							</pattern>
							<pattern id="sgrid-10mm" x={bounds.x0} y="0" width="10" height="10" patternUnits="userSpaceOnUse">
								<rect width="10" height="10" fill="url(#sgrid-1mm)" />
								<path d="M 10 0 L 0 0 0 10" fill="none" stroke="rgba(130,180,220,0.55)" stroke-width="0.1" />
							</pattern>
						</defs>
						{#if showGrid}
							<rect x={bounds.x0} y="0" width={bounds.x1 - bounds.x0} height={bounds.y1 - bounds.y0} fill="url(#sgrid-10mm)" />
						{/if}
						<!-- Which way is which: the OT-2's front (low y, toward the operator) is the bottom of the plane. -->
						<text x={(bounds.x0 + bounds.x1) / 2} y={bounds.y1 - bounds.y0 - 0.8} font-size="1.3" text-anchor="middle" fill="rgba(200,220,240,0.55)" style="pointer-events:none; user-select:none;">▼ Front · Toward You (−y)</text>
						<text x={(bounds.x0 + bounds.x1) / 2} y="1.6" font-size="1.3" text-anchor="middle" fill="rgba(200,220,240,0.55)" style="pointer-events:none; user-select:none;">Back Of The OT-2 (+y)</text>
						<!-- Gate and row directions of the lattice at this rotation. -->
						<defs>
							<marker id="sarrow" viewBox="0 0 4 4" refX="3.5" refY="2" markerWidth="4" markerHeight="4" orient="auto"><path d="M0,0 L4,2 L0,4 z" fill="rgba(0,255,255,0.7)" /></marker>
						</defs>
						<line x1={wells[0].rigid.x} y1={cy(wells[0].rigid.y)} x2={wells[0].rigid.x + gateDir.x * 1.25} y2={cy(wells[0].rigid.y + gateDir.y * 1.25)} stroke="rgba(0,255,255,0.45)" stroke-width="0.12" marker-end="url(#sarrow)" style="pointer-events:none;" />
						<text x={wells[0].rigid.x + gateDir.x * 1.35} y={cy(wells[0].rigid.y + gateDir.y * 1.35)} font-size="1.1" text-anchor="middle" fill="rgba(0,255,255,0.7)" style="pointer-events:none; user-select:none;">Gates 4→1</text>
						<line x1={wells[0].rigid.x} y1={cy(wells[0].rigid.y)} x2={wells[0].rigid.x + rowDir.x * 1.25} y2={cy(wells[0].rigid.y + rowDir.y * 1.25)} stroke="rgba(0,255,255,0.45)" stroke-width="0.12" marker-end="url(#sarrow)" style="pointer-events:none;" />
						<text x={wells[0].rigid.x + rowDir.x * 1.35} y={cy(wells[0].rigid.y + rowDir.y * 1.35)} font-size="1.1" text-anchor="middle" fill="rgba(0,255,255,0.7)" style="pointer-events:none; user-select:none;">Rows 1→3</text>
						<!-- reagent holes: orientation only -->
						{#each wells as w (`rg-${w.name}`)}
							<circle cx={w.reagent.x} cy={cy(w.reagent.y)} r={wellR * 0.8} fill="rgba(80,170,215,0.35)" style="pointer-events:none;" />
						{/each}
						<!-- rigid lattice position of a corrected hole -->
						{#if showRigid}
							{#each wells as w (`rigid-${w.name}`)}
								{#if w.offset.dx !== 0 || w.offset.dy !== 0}
									<circle cx={w.rigid.x} cy={cy(w.rigid.y)} r={wellR} fill="none" stroke="rgba(217,160,80,0.45)" stroke-width="0.12" stroke-dasharray="0.3 0.2" style="pointer-events:none;" />
									<line x1={w.rigid.x} y1={cy(w.rigid.y)} x2={w.x} y2={cy(w.y)} stroke="rgba(217,160,80,0.6)" stroke-width="0.1" style="pointer-events:none;" />
								{/if}
							{/each}
						{/if}
						{#each wells as w (w.name)}
							{@const sel = selection.has(w.name)}
							<circle
								cx={w.x} cy={cy(w.y)} r={wellR}
								fill={sel ? 'var(--color-tron-cyan)' : refWell === w.name ? '#f59e0b' : 'rgba(217,160,80,0.65)'}
								stroke={w.index === 0 ? 'var(--color-tron-cyan)' : sel ? 'var(--color-tron-cyan)' : 'none'}
								stroke-width={w.index === 0 ? 0.25 : 0.15}
								onpointerdown={(e) => { e.stopPropagation(); }}
								onclick={(e) => { e.stopPropagation(); toggleWell(w.name, e.shiftKey || e.ctrlKey || e.metaKey); }}
								role="button" tabindex="-1"
							><title>{w.name} (row {w.row}, gate {w.gate}{w.index === 0 ? ', first/taught' : ''}) — x {w.x.toFixed(2)} y {w.y.toFixed(2)} z {w.z.toFixed(2)}{w.offset.dx || w.offset.dy || w.offset.dz ? ` · correction ${w.offset.dx}, ${w.offset.dy}, ${w.offset.dz}` : ''}</title></circle>
							<text x={w.x} y={cy(w.y) - wellR - 0.4} font-size="1.1" text-anchor="middle" fill="rgba(200,220,240,0.7)" style="pointer-events:none; user-select:none;">{w.name}</text>
						{/each}
						{#if boxRect}
							<rect x={boxRect.x} y={boxRect.y} width={boxRect.w} height={boxRect.h} fill="rgba(0,255,255,0.12)" stroke="var(--color-tron-cyan)" stroke-width="0.15" />
						{/if}
					</svg>
				</div>
			</div>
		</section>

		<!-- Jog (right) -->
		<section class="rounded-lg border border-[var(--color-tron-cyan)]/30 bg-[var(--color-tron-surface)]/40 p-3">
			<div class="flex items-center justify-between">
				<h2 class="text-[length:var(--cal-stage-jog-heading)] font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">Jog</h2>
				{#if !runId}
					<button type="button" onclick={() => startMaintenance()} disabled={connecting || !robotId || locked || !pickersReady} class="rounded border border-[var(--color-tron-cyan)] bg-[var(--color-tron-cyan)]/15 px-3 py-1.5 text-[length:var(--cal-stage-jog-button)] font-bold text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/25 disabled:opacity-40">{connecting ? 'Opening…' : 'Open Run'}</button>
				{:else}
					<div class="flex gap-2">
						<button type="button" onclick={homeRobot} disabled={busy} class="rounded border border-[var(--color-tron-border)] px-2 py-1 text-[length:var(--cal-stage-jog-button)] hover:border-[var(--color-tron-cyan)] disabled:opacity-40" style="color: var(--color-tron-text)">Home</button>
						<button type="button" onclick={stopMaintenance} disabled={busy} class="rounded border border-amber-500/40 bg-amber-900/15 px-2 py-1 text-[length:var(--cal-stage-jog-button)] text-amber-300 disabled:opacity-40">Close</button>
					</div>
				{/if}
			</div>
			{#if runId}<p class="mt-1 text-[length:var(--cal-stage-jog-text-large)]" style="color: var(--color-tron-text-secondary)">Pipette {pipetteName} ({pipetteMount})</p>{/if}
			<div class="mt-2 flex flex-wrap items-center gap-2 text-[length:var(--cal-stage-jog-text-larger)]" style="color: var(--color-tron-text-secondary)">
				<label>Step <select bind:value={stepSize} class="rounded border border-[var(--color-tron-border)] bg-black/30 px-1 py-0.5 font-mono text-[length:var(--cal-stage-jog-field)]" style="color: var(--color-tron-text)">
					<option value={0.1}>0.1</option><option value={0.5}>0.5</option><option value={1}>1</option><option value={5}>5</option><option value={10}>10</option><option value={25}>25</option>
				</select> mm</label>
				<label>Z <select bind:value={zAxis} class="rounded border border-[var(--color-tron-border)] bg-black/30 px-1 py-0.5 font-mono text-[length:var(--cal-stage-jog-field)]" style="color: var(--color-tron-text)"><option value="leftZ">leftZ</option><option value="rightZ">rightZ</option></select></label>
			</div>
			<div class="mt-2 grid grid-cols-3 gap-1">
				<div></div>
				<button type="button" disabled={!pipetteId || busy} onclick={() => jogAxis('y', stepSize)} class={pad} style="color: var(--color-tron-text)">Y +</button>
				<div></div>
				<button type="button" disabled={!pipetteId || busy} onclick={() => jogAxis('x', -stepSize)} class={pad} style="color: var(--color-tron-text)">X −</button>
				<div class="flex items-center justify-center text-[length:var(--cal-stage-jog-text)]" style="color: var(--color-tron-text-secondary)">XY</div>
				<button type="button" disabled={!pipetteId || busy} onclick={() => jogAxis('x', stepSize)} class={pad} style="color: var(--color-tron-text)">X +</button>
				<div></div>
				<button type="button" disabled={!pipetteId || busy} onclick={() => jogAxis('y', -stepSize)} class={pad} style="color: var(--color-tron-text)">Y −</button>
				<div></div>
			</div>
			<div class="mt-1 grid grid-cols-2 gap-1">
				<button type="button" disabled={!pipetteId || busy} onclick={() => jogAxis(zAxis, stepSize)} class={pad} style="color: var(--color-tron-text)">Z + Up</button>
				<button type="button" disabled={!pipetteId || busy} onclick={() => jogAxis(zAxis, -stepSize)} class={pad} style="color: var(--color-tron-text)">Z − Down</button>
			</div>
			<div class="mt-2 flex items-center justify-between rounded border border-[var(--color-tron-border)] bg-black/30 p-2 font-mono text-[length:var(--cal-stage-jog-value)]" style="color: var(--color-tron-text)">
				<span>x {liveX !== null ? liveX.toFixed(2) : '—'}</span>
				<span>y {liveY !== null ? liveY.toFixed(2) : '—'}</span>
				<span>z {liveZ !== null ? liveZ.toFixed(2) : '—'}</span>
			</div>
			{#if rim && liveZ !== null}
				<p class="mt-1 text-[length:var(--cal-stage-jog-text)]" style="color: var(--color-tron-text-secondary)">tip end {Math.abs(liveDepth ?? 0).toFixed(2)} mm {(liveDepth ?? 0) >= 0 ? 'below' : 'above'} the taught rim</p>
			{/if}
			{#if runId && !hasTip}
				<p class="mt-2 rounded border border-amber-400/40 bg-amber-900/15 px-1.5 py-1 text-[length:var(--cal-stage-jog-message)] leading-tight text-amber-200">⚠ No Tip In This Run: Move To Hole Sends The Bare Pipette To The Hole Height, So A Tip On The Pipette Goes A Full Tip Length Lower Into The Cart.</p>
			{/if}
			<div class="mt-2 grid grid-cols-2 gap-2">
				<button type="button" onclick={moveToSelectedHole} disabled={!pipetteId || busy || selCount !== 1 || !taught} class="rounded border border-[var(--color-tron-cyan)]/40 px-2 py-2 text-[length:var(--cal-stage-jog-button)] text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/10 disabled:opacity-40" title="Select exactly one hole — parks the tip 2 mm above its rim, this tip's adjust applied">Move To {spec.well}</button>
				<button type="button" onclick={captureOffset} disabled={!pipetteId || busy || !nominal} class="rounded border border-green-500/50 bg-green-900/20 px-2 py-2 text-[length:var(--cal-stage-jog-button)] font-bold text-green-300 hover:bg-green-900/30 disabled:opacity-40">Capture Offset</button>
			</div>

			<!-- Tip -->
			<div class="mt-3 rounded border border-[var(--color-tron-border)] bg-black/20 p-2">
				<div class="mb-1 flex items-center justify-between text-[length:var(--cal-stage-jog-text-large)]" style="color: var(--color-tron-text-secondary)">
					<span class="font-bold uppercase tracking-wider">Tip</span>
					<span>{hasTip ? '🟢 Tip On' : 'No Tip'} · {pip} · {tipUl} µL Rack{tipAdjust ? ` · Zeroed (${tipAdjust.x}, ${tipAdjust.y})` : ''}</span>
				</div>
				<div class="mb-2 flex items-center gap-2 text-[length:var(--cal-stage-jog-text)]" style="color: var(--color-tron-text-secondary)">
					<span>Pick From</span>
					<input type="text" bind:value={tipWell} disabled={busy} class="w-12 rounded border border-[var(--color-tron-border)] bg-black/40 px-1 py-0.5 text-center font-mono text-[length:var(--cal-stage-jog-field-small)]" style="color: var(--color-tron-text)" title="Rack position of the next fresh tip (column-major). Overtype if the rack was reloaded." />
					{#if L.teach?.nextTipWell}<span title="Where the robot's tip tracker / Studio cursor says the next fresh tip is">Next Fresh: <span class="font-mono">{L.teach.nextTipWell}</span> · {L.teach.nextTipSource}</span>{/if}
					<button type="button" onclick={() => (tipWell = 'A1')} disabled={busy} class="rounded border border-[var(--color-tron-border)] px-1.5 py-0.5 hover:border-[var(--color-tron-cyan)]/60" title="Rack was refilled — start from A1 again">Refilled → A1</button>
				</div>
				{#if !L.teach?.calibrator || L.teach.calibrator.source === 'default'}
					<p class="mb-1 rounded border border-amber-400/40 bg-amber-900/15 px-1.5 py-1 text-[length:var(--cal-stage-jog-message)] leading-tight text-amber-200">No calibrator point taught for {robotName}; the probe uses the protocol default.</p>
				{/if}
				<button type="button" onclick={() => calibrateTip()} disabled={busy || !!calibrating || !pipetteId } class="w-full rounded border border-purple-400/50 bg-purple-900/20 px-2 py-2 text-[length:var(--cal-stage-jog-button)] font-bold text-purple-200 hover:bg-purple-900/30 disabled:opacity-40" title="Drops any tip already on, picks up a fresh {pip} tip, travels to the tip calibrator, then runs the slow limit-switch probe ({tipProfile} profile, probe Z = {zCalKey}). Keeps the tip on for tuning.">
					{calibrating === 'pickUp' ? 'Calibrating Tip…' : `Pick Up A ${pip} Tip And Calibrate`}
				</button>
				<button type="button" onclick={() => calibrateTip(false)} disabled={busy || !!calibrating || !pipetteId } class="mt-1 w-full rounded border border-purple-400/50 bg-purple-900/20 px-2 py-1.5 text-[length:var(--cal-stage-jog-button-small)] font-semibold text-purple-200 hover:bg-purple-900/30 disabled:opacity-40" title="Probes the tip already on the pipette ({tipProfile} profile, probe Z = {zCalKey}). No pick-up.">{calibrating === 'noPickUp' ? 'Calibrating Tip…' : 'Calibrate Without Picking Up Tip'}</button>
				<button type="button" onclick={swapTipAction} disabled={!pipetteId || busy} class="mt-1 w-full rounded border border-amber-400/50 bg-amber-900/15 px-2 py-1.5 text-[length:var(--cal-stage-jog-button-small)] font-semibold text-amber-200 hover:bg-amber-900/25 disabled:opacity-40" title="Drops the current tip in the trash, then picks the next fresh one from slot 11. Clears the probe adjust — Calibrate tip again before capturing.">Swap Tip</button>
				<button type="button" onclick={pickUpTipAction} disabled={!pipetteId || busy} class="mt-1 w-full rounded border border-[var(--color-tron-cyan)]/40 px-2 py-1.5 text-[length:var(--cal-stage-jog-button-small)] text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/10 disabled:opacity-40" title="Just picks up a tip from slot 11 — no travel to the calibrator, no probe.">{hasTip ? 'Pick Up Another Tip' : 'Pick Up Tip Without Probing'}</button>
				<button type="button" onclick={dropTipAction} class="mt-1 w-full rounded border border-[var(--color-tron-border)] px-2 py-1.5 text-[length:var(--cal-stage-jog-button-small)] hover:border-amber-400/60" style="color: var(--color-tron-text-secondary)">Drop Tip</button>
				{#if tipAdjust}
					<button type="button" onclick={() => (tipAdjust = null)} class="mt-1 w-full rounded border border-[var(--color-tron-border)] px-2 py-1 text-[length:var(--cal-stage-jog-button-smaller)] hover:border-amber-400/60" style="color: var(--color-tron-text-secondary)">Clear Tip Adjust</button>
				{/if}
			</div>

			<!-- Offset → selection -->
			<div class="mt-3 rounded border border-[var(--color-tron-border)] bg-black/20 p-2">
				<div class="mb-1 text-[length:var(--cal-stage-jog-heading-small)] font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">Offset → Selection</div>
				<div class="mt-2 grid grid-cols-3 gap-2 text-[length:var(--cal-stage-jog-text-larger)]" style="color: var(--color-tron-text-secondary)">
					<label>dx <input type="number" step="0.01" bind:value={dx} class="mt-0.5 w-full rounded border border-[var(--color-tron-border)] bg-black/30 px-1 py-1 font-mono" style="color: var(--color-tron-text)" /></label>
					<label>dy <input type="number" step="0.01" bind:value={dy} class="mt-0.5 w-full rounded border border-[var(--color-tron-border)] bg-black/30 px-1 py-1 font-mono" style="color: var(--color-tron-text)" /></label>
					<label>dz <input type="number" step="0.01" bind:value={dz} class="mt-0.5 w-full rounded border border-[var(--color-tron-border)] bg-black/30 px-1 py-1 font-mono" style="color: var(--color-tron-text)" /></label>
				</div>
				<button type="button" onclick={applyToSelection} disabled={busy || selCount === 0 || !taught} class="mt-2 w-full rounded border border-green-500/50 bg-green-900/20 px-3 py-2 text-[length:var(--cal-stage-jog-button-large)] font-bold text-green-300 hover:bg-green-900/30 disabled:opacity-40">Apply To {selCount} Selected {selCount === 1 ? spec.well : spec.wells}</button>
				<button type="button" onclick={applyGlobalShift} disabled={busy || !taught} class="mt-2 w-full rounded border border-[var(--color-tron-cyan)]/50 bg-[var(--color-tron-cyan)]/10 px-3 py-2 text-[length:var(--cal-stage-jog-button)] font-semibold text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/20 disabled:opacity-40">⤧ Shift Whole Cart By This Offset</button>
				<button type="button" onclick={undoLast} disabled={busy || undoStack.length === 0} class="mt-2 w-full rounded border border-amber-500/50 bg-amber-900/15 px-3 py-2 text-[length:var(--cal-stage-jog-button)] font-semibold text-amber-300 hover:bg-amber-900/25 disabled:opacity-40" title="Revert the last applied shift (offset, whole cart, set-position or align)">↶ Undo Last {undoStack.length ? `(${undoStack.length})` : ''}</button>
			</div>
		</section>
	</div>

	<!-- Every smaller card packs into balanced columns under the canvas: no empty cells. -->
	<div class="-mb-3 columns-1 gap-3 sm:columns-2 lg:columns-3 xl:columns-4">
		<!-- The stage's own teach points: what a deck definition would otherwise carry -->
		<section class="mb-3 break-inside-avoid rounded-lg border {taught ? 'border-[var(--color-tron-border)]' : 'border-amber-500/40'} bg-[var(--color-tron-surface)] p-3 space-y-2">
			<h2 class="text-[length:var(--cal-stage-first-hole-heading)] font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">Stage · First {spec.well}</h2>
			<div class="font-mono text-[length:var(--cal-stage-first-hole-value)]" style="color: var(--color-tron-cyan)">{rim ? `x ${fmt3(rim.x)} · y ${fmt3(rim.y)} · z ${fmt3(rim.z)}` : 'not taught'}</div>
			<p class="text-[length:var(--cal-stage-first-hole-text)]" style="color: var(--color-tron-text-secondary)">
				{#if rim?.taughtAt}Taught {when(rim.taughtAt)}{rim.taughtBy ? ` by ${rim.taughtBy}` : ''}.{/if}
				{#if rim?.tipAdjust}Probe at teach <span class="font-mono">{rim.tipAdjust.x}, {rim.tipAdjust.y}</span>.{:else if rim}<span class="text-amber-300"> Taught without a probed tip — teach again.</span>{/if}
			</p>
			<button type="button" onclick={saveFirstHole} disabled={!pipetteId || busy || !hasTip || !tipAdjust || locked} class="w-full rounded border border-green-500/50 bg-green-900/20 px-3 py-2 text-[length:var(--cal-stage-first-hole-button)] font-bold text-green-300 hover:bg-green-900/30 disabled:opacity-40" title={!hasTip || !tipAdjust ? 'Calibrate the tip first — the point is saved tip-neutral' : ''}>Save Here As First {spec.well}</button>
		</section>
		<section class="mb-3 break-inside-avoid rounded-lg border {depthMm === null ? 'border-amber-500/40' : 'border-[var(--color-tron-border)]'} bg-[var(--color-tron-surface)] p-3 space-y-2">
			<h2 class="text-[length:var(--cal-stage-dispense-depth-heading)] font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">Stage · Dispense Depth</h2>
			<div class="font-mono text-[length:var(--cal-stage-dispense-depth-value)]" style="color: var(--color-tron-cyan)">{#if depthMm !== null}{Math.abs(depthMm)} mm {depthMm >= 0 ? 'below' : 'above'} the rim{#if rim} · tip end z {dispenseZ(rim.z, depthMm ?? spec.depthDefault).toFixed(2)}{/if}{:else}not taught — protocol would hover {Math.abs(spec.depthDefault)} mm above{/if}</div>
			<p class="text-[length:var(--cal-stage-dispense-depth-text)]" style="color: var(--color-tron-text-secondary)">Allowed {spec.depthLimits.min} to {spec.depthLimits.max} mm.{#if calibration?.dispenseDepth?.taughtAt} Taught {when(calibration.dispenseDepth.taughtAt)}.{/if}</p>
			{#if rim && liveZ !== null}<p class="text-[length:var(--cal-stage-dispense-depth-message)] {liveDepthOk ? 'text-green-300' : 'text-amber-300'}">Tip end now {Math.abs(liveDepth ?? 0).toFixed(2)} mm {(liveDepth ?? 0) >= 0 ? 'below' : 'above'} the rim{liveDepthOk ? '' : ' — outside the allowed range'}.</p>{/if}
			<div class="grid grid-cols-2 gap-2">
				<button type="button" onclick={goToDispenseHeight} disabled={!pipetteId || busy || !hasTip || !rim} class={pad} style="color: var(--color-tron-text)">Go To Dispense Height</button>
				<button type="button" onclick={saveDispenseDepth} disabled={!pipetteId || busy || !hasTip || !rim || !liveDepthOk || locked} class="rounded border border-green-500/50 bg-green-900/20 py-2 text-[length:var(--cal-stage-dispense-depth-button)] font-bold text-green-300 hover:bg-green-900/30 disabled:opacity-40">Save Depth Here</button>
			</div>
		</section>
		<section class="mb-3 break-inside-avoid rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] p-3 space-y-2">
			<h2 class="text-[length:var(--cal-stage-geometry-heading)] font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">Stage · Geometry</h2>
			<div class="grid grid-cols-2 gap-2 text-[length:var(--cal-stage-geometry-text)]" style="color: var(--color-tron-text-secondary)">
				<label>Cart Rotation (°) <input type="number" step="0.5" min="-360" max="360" bind:value={rotationDeg} class="mt-0.5 w-full rounded border border-[var(--color-tron-border)] bg-black/30 px-1 py-1 font-mono" style="color: var(--color-tron-text)" /></label>
				<div class="text-[length:var(--cal-stage-geometry-text-small)]">Travel Height<span class="mt-0.5 block" style="color: var(--color-tron-text-secondary)">All The Way Up</span></div>
			</div>
			<div class="grid grid-cols-3 gap-2">
				<button type="button" onclick={() => void rotateCart(-90)} disabled={busy || locked} class="rounded border border-[var(--color-tron-cyan)]/50 px-2 py-2 text-[length:var(--cal-stage-geometry-button)] text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/10 disabled:opacity-40" title="Quarter turn counter-clockwise, saved immediately">⟲ 90°</button>
				<button type="button" onclick={saveGeometry} disabled={busy || locked} class="rounded border border-[var(--color-tron-cyan)] bg-[var(--color-tron-cyan)]/15 px-3 py-2 text-[length:var(--cal-stage-geometry-button)] font-bold text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/25 disabled:opacity-40">Save Geometry</button>
				<button type="button" onclick={() => void rotateCart(90)} disabled={busy || locked} class="rounded border border-[var(--color-tron-cyan)]/50 px-2 py-2 text-[length:var(--cal-stage-geometry-button)] text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/10 disabled:opacity-40" title="Quarter turn clockwise, saved immediately">90° ⟳</button>
			</div>
		</section>
		<section class="mb-3 break-inside-avoid rounded-lg border {calibration?.scanPosition ? 'border-[var(--color-tron-border)]' : 'border-amber-500/40'} bg-[var(--color-tron-surface)] p-3 space-y-2">
			<div class="flex items-center justify-between">
				<h2 class="text-[length:var(--cal-stage-scan-position-heading)] font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">Stage · Scan Position</h2>
				<button type="button" onclick={fireTestScan} disabled={testScanInFlight || !runId} class="rounded border border-[var(--color-tron-cyan)] px-2 py-1 text-[length:var(--cal-stage-scan-position-button-small)] font-bold text-[var(--color-tron-cyan)] disabled:opacity-40">{testScanInFlight ? 'Reading…' : 'Test Scan'}</button>
			</div>
			<div class="font-mono text-[length:var(--cal-stage-scan-position-value)]" style="color: var(--color-tron-cyan)">{calibration?.scanPosition ? `x ${fmt3(calibration.scanPosition.x)} · y ${fmt3(calibration.scanPosition.y)} · z ${fmt3(calibration.scanPosition.z)}` : 'not taught'}</div>
			<p class="text-[length:var(--cal-stage-scan-position-text)]" style="color: var(--color-tron-text-secondary)">{#if calibration?.scanPosition?.testScanBarcode}Test read <span class="font-mono">{calibration.scanPosition.testScanBarcode}</span>.{/if}</p>
			{#if testScanLatest}<div class="break-all rounded bg-black/40 p-2 font-mono text-[length:var(--cal-stage-scan-position-value)]" style="color: var(--color-tron-cyan)">{testScanLatest}</div>{:else if testScanError}<p class="text-[length:var(--cal-stage-scan-position-message)] text-red-300">{testScanError}</p>{/if}
			<div class="grid grid-cols-2 gap-2">
				<button type="button" onclick={() => void act(async () => { await moveAbs(calibration!.scanPosition!, { lift: true }); msg = 'At the scan position.'; await refreshPosition(); })} disabled={!pipetteId || busy || !calibration?.scanPosition} class={pad} style="color: var(--color-tron-text)">Move To</button>
				<button type="button" onclick={saveScanPosition} disabled={!pipetteId || busy || hasTip || locked} class="rounded border border-green-500/50 bg-green-900/20 py-2 text-[length:var(--cal-stage-scan-position-button)] font-bold text-green-300 hover:bg-green-900/30 disabled:opacity-40" title={hasTip ? 'Drop the tip first — the sweep runs without one' : ''}>Save Here (No Tip)</button>
			</div>
		</section>
		<!-- Tip calibrator: the fixture point the probe uses — taught here, robot-keyed (the arm's OT-2 has no deck). -->
		<section class="mb-3 break-inside-avoid rounded-lg border border-purple-400/40 bg-[var(--color-tron-surface)] p-3">
			<div class="flex items-center justify-between">
				<h2 class="text-[length:var(--cal-stage-tip-calibrator-heading)] font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">Tip Calibrator</h2>
				<span class="text-[length:var(--cal-stage-tip-calibrator-message)] {L.teach?.calibrator?.source === 'default' ? 'text-amber-300' : ''}" style={L.teach?.calibrator?.source === 'default' ? '' : 'color: var(--color-tron-text-secondary)'}>
					{#if !L.teach?.calibrator || L.teach.calibrator.source === 'default'}Not Taught · Protocol Defaults{:else}{L.teach.calibrator.source}{L.teach.calibrator.taughtAt ? ` · ${when(L.teach.calibrator.taughtAt)}` : ''}{L.teach.calibrator.taughtBy ? ` · ${L.teach.calibrator.taughtBy}` : ''}{/if}
				</span>
			</div>
			<div class="mt-2 grid grid-cols-3 gap-1 text-[length:var(--cal-stage-tip-calibrator-text)]" style="color: var(--color-tron-text-secondary)">
				<label>calX <input type="number" step="0.1" bind:value={calX} class="mt-0.5 w-full rounded border border-[var(--color-tron-border)] bg-black/30 px-1 py-0.5 font-mono" style="color: var(--color-tron-text)" /></label>
				<label>calY <input type="number" step="0.1" bind:value={calY} class="mt-0.5 w-full rounded border border-[var(--color-tron-border)] bg-black/30 px-1 py-0.5 font-mono" style="color: var(--color-tron-text)" /></label>
				<label title="Pre-probe travel height: where the tip parks before the probe runs. Never the touch-off depth.">Approach Z <input type="number" step="0.1" min={CAL_Z_MIN} max={CAL_Z_MAX} bind:value={calZ} class="mt-0.5 w-full rounded border border-[var(--color-tron-border)] bg-black/30 px-1 py-0.5 font-mono" style="color: var(--color-tron-text)" /></label>
			</div>
			<div class="mt-2 grid grid-cols-2 gap-2 rounded border border-purple-400/30 bg-purple-900/10 p-1.5 text-[length:var(--cal-stage-tip-calibrator-text)]" style="color: var(--color-tron-text-secondary)">
				<label class="block" title="Touch-off depth the limit-switch probe descends to — z_cal for this robot">Probe Z · {pip} ({zCalKey})
					<input type="number" step="0.1" min={CAL_Z_MIN} max={CAL_Z_MAX} bind:value={probeZ} class="mt-0.5 w-full rounded border border-purple-400/40 bg-black/30 px-1 py-0.5 font-mono" style="color: var(--color-tron-text)" />
				</label>
				<label class="block" title="Largest probe adjust the fill accepts before it stops (raw, carries this fixture's baseline). Blank = the protocol's 4.0">Max Tip Adjust (mm)
					<input type="number" step="0.1" min="0.3" max="12" bind:value={maxAdjust} class="mt-0.5 w-full rounded border border-purple-400/40 bg-black/30 px-1 py-0.5 font-mono" style="color: var(--color-tron-text)" />
				</label>
			</div>
			<button type="button" onclick={goToCalibrator} disabled={!pipetteId || busy} class="mt-2 w-full rounded border border-[var(--color-tron-cyan)]/40 px-2 py-1.5 text-[length:var(--cal-stage-tip-calibrator-button)] text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/10 disabled:opacity-40" title="Park at the approach point so you can jog onto the fixture — no probe">Go To Calibrator</button>
			<div class="mt-1 grid grid-cols-2 gap-2">
				<button type="button" onclick={captureCalibratorFromLive} disabled={busy || liveX === null} class="rounded border border-[var(--color-tron-border)] px-2 py-1.5 text-[length:var(--cal-stage-tip-calibrator-button)] hover:border-[var(--color-tron-cyan)] disabled:opacity-40" style="color: var(--color-tron-text)" title="Jog the tip between the prongs at the depth the probe should touch them, then press: calX / calY and Probe Z come from the live position, Approach Z 5 mm above it">From Live ↧</button>
				<button type="button" onclick={saveCalibratorPosition} disabled={busy || !robotId} class="rounded border border-green-500/40 bg-green-900/15 px-2 py-1.5 text-[length:var(--cal-stage-tip-calibrator-button)] font-semibold text-green-300 hover:bg-green-900/25 disabled:opacity-40">Save → {robotName}</button>
			</div>
		</section>
		<!-- Protocol on robot (the Studio's "Sync" — nothing to upload here) -->
		<section class="mb-3 break-inside-avoid rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] p-3">
			<h2 class="text-[length:var(--cal-stage-protocol-on-robot-heading)] font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">Protocol On Robot</h2>
			<div class="mt-2 space-y-1 text-[length:var(--cal-stage-protocol-on-robot-text)]">
				{#if !L.protocol}
					<p class="text-amber-300">No {line === 'reagent' ? 'reagent stage' : 'wax-filling'} protocol on {robotName}.</p>
				{:else if !L.protocol.declaresCartLocation}
					<p class="text-amber-300"><span class="font-mono">{L.protocol.protocolName}</span> is the carriage protocol; it reads no stage calibration.</p>
				{:else}
					<p style="color: var(--color-tron-text)">✓ <span class="font-mono">{L.protocol.protocolName}</span> reads the first hole, rotation and dispense depth.</p>
					<p class={L.teach?.protocolDeclaresHoleOffsets ? '' : 'text-amber-300'} style={L.teach?.protocolDeclaresHoleOffsets ? 'color: var(--color-tron-text)' : ''}>
						{L.teach?.protocolDeclaresHoleOffsets ? '✓ reads the per-hole corrections (hole_01…12).' : '○ This upload predates per-hole corrections; Apply / Align will not reach the fill.'}
					</p>
				{/if}
			</div>
			<button type="button" onclick={() => void invalidateAll()} class="mt-2 w-full rounded border border-[var(--color-tron-border)] px-2 py-1.5 text-[length:var(--cal-stage-protocol-on-robot-button)] hover:border-[var(--color-tron-cyan)]" style="color: var(--color-tron-text)">Re-Check</button>
		</section>
		<section class="mb-3 break-inside-avoid rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] p-3">
			<h2 class="text-[length:var(--cal-stage-tour-fill-motion-heading)] font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">Tour / Fill Motion</h2>
			{#if dryRunning}
				<div class="mb-1 text-center text-[length:var(--cal-stage-tour-fill-motion-message)] {dryPaused ? 'text-amber-300' : ''}" style={dryPaused ? '' : 'color: var(--color-tron-cyan)'}>{dryPaused ? 'Paused' : `Dry Fill${dryStatus ? `: ${dryStatus}` : ''}`}</div>
				<div class="grid grid-cols-2 gap-1">
					{#if dryPaused}
						<button type="button" onclick={() => (dryPaused = false)} class="rounded border border-[var(--color-tron-cyan)]/40 py-2 text-[length:var(--cal-stage-tour-fill-motion-button)] text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/10">Resume</button>
					{:else}
						<button type="button" onclick={() => (dryPaused = true)} class="rounded border border-amber-500/40 bg-amber-900/15 py-2 text-[length:var(--cal-stage-tour-fill-motion-button)] text-amber-300">Pause</button>
					{/if}
					<button type="button" onclick={() => { dryStop = true; dryPaused = false; }} class="rounded border border-red-500/40 bg-red-900/15 py-2 text-[length:var(--cal-stage-tour-fill-motion-button)] text-red-300">Stop</button>
				</div>
			{:else if touring}
				<div class="mb-1 text-center text-[length:var(--cal-stage-tour-fill-motion-text)]" style="color: var(--color-tron-cyan)">{tourIndex + 1} / {tourWells.length} — {tourWells[tourIndex]}</div>
				<div class="grid grid-cols-4 gap-1">
					<button type="button" onclick={tourPrev} disabled={busy || tourIndex === 0} class={pad} style="color: var(--color-tron-text)">‹ Prev</button>
					<button type="button" onclick={tourNext} disabled={busy || tourIndex >= tourWells.length - 1} class={pad} style="color: var(--color-tron-text)">Next ›</button>
					{#if tourPlaying}
						<button type="button" onclick={() => (tourPlaying = false)} class="rounded border border-amber-500/40 bg-amber-900/15 py-1.5 text-[length:var(--cal-stage-tour-fill-motion-button)] text-amber-300">Pause</button>
					{:else}
						<button type="button" onclick={tourPlay} disabled={busy || tourIndex >= tourWells.length - 1} class="rounded border border-[var(--color-tron-cyan)]/40 py-1.5 text-[length:var(--cal-stage-tour-fill-motion-button)] text-[var(--color-tron-cyan)] disabled:opacity-40">Play</button>
					{/if}
					<button type="button" onclick={tourStop} class="rounded border border-red-500/40 bg-red-900/15 py-1.5 text-[length:var(--cal-stage-tour-fill-motion-button)] text-red-300">Stop</button>
				</div>
			{:else if fillMotionRunning}
				{#if fillPaused}<div class="mb-1 text-center text-[length:var(--cal-stage-tour-fill-motion-message)] text-amber-300">Paused</div>{/if}
				<div class="grid grid-cols-2 gap-1">
					{#if fillPaused}
						<button type="button" onclick={resumeFillMotion} class="rounded border border-[var(--color-tron-cyan)]/40 py-2 text-[length:var(--cal-stage-tour-fill-motion-button)] text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/10">▶ Resume</button>
					{:else}
						<button type="button" onclick={pauseFillMotion} class="rounded border border-amber-500/40 bg-amber-900/15 py-2 text-[length:var(--cal-stage-tour-fill-motion-button)] text-amber-300">❚❚ Pause</button>
					{/if}
					<button type="button" onclick={stopFillMotion} class="rounded border border-red-500/40 bg-red-900/15 py-2 text-[length:var(--cal-stage-tour-fill-motion-button)] text-red-300">■ Stop</button>
				</div>
			{:else}
				<div class="grid grid-cols-2 gap-1">
					<button type="button" onclick={startTour} disabled={!pipetteId || busy || !taught} class="rounded border border-[var(--color-tron-cyan)]/40 px-2 py-2 text-[length:var(--cal-stage-tour-fill-motion-button)] text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/10 disabled:opacity-40" >Run Through All {spec.wells}</button>
					<button type="button" onclick={runFillMotion} disabled={!pipetteId || busy || selCount === 0 || !taught} class="rounded border border-[var(--color-tron-cyan)]/40 px-2 py-2 text-[length:var(--cal-stage-tour-fill-motion-button)] text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/10 disabled:opacity-40" title="The stage protocol's exact approach at the selected hole(s): all the way up → pre-jump → dispense depth → dwell → pre-jump → all the way up">▶ Fill Motion ({selCount} Selected)</button>
					<button type="button" onclick={runDryFill} disabled={!robotId || busy || locked} class="col-span-2 rounded border border-[var(--color-tron-cyan)]/40 px-2 py-2 text-[length:var(--cal-stage-tour-fill-motion-button)] text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/10 disabled:opacity-40" title={dryBlocked ?? ''}>Dry Fill All {spec.wells}</button>
				</div>
				<div class="mt-2 flex flex-wrap items-center gap-2 text-[length:var(--cal-stage-tour-fill-motion-text)]" style="color: var(--color-tron-text-secondary)">
					<span class="opacity-70">Fill:</span>
					<label class="flex items-center gap-1"><input type="checkbox" bind:checked={fillMatchProtocol} /> Protocol Speed</label>
					{#if !fillMatchProtocol}<label>Cap <input type="number" min="1" max="400" step="1" bind:value={fillSpeed} class="w-14 rounded border border-[var(--color-tron-border)] bg-black/30 px-1 py-0.5 font-mono" style="color: var(--color-tron-text)" /> mm/s</label>{/if}
					<label>Dwell <input type="number" min="0" max="5000" step="50" bind:value={fillDwellMs} class="w-16 rounded border border-[var(--color-tron-border)] bg-black/30 px-1 py-0.5 font-mono" style="color: var(--color-tron-text)" /> ms</label>
				</div>
			{/if}
		</section>
		<section class="mb-3 break-inside-avoid rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] p-3">
			<h2 class="text-[length:var(--cal-stage-set-position-selection-heading)] font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">Set Position → Selection</h2>
			<div class="mt-1 text-[length:var(--cal-stage-set-position-selection-value)] font-mono" style="color: var(--color-tron-text-secondary)">{anchor ? `Anchor: ${anchor}${selCount > 1 ? ` (+${selCount - 1} more)` : ''}` : `Select One Or More ${spec.wells}`}</div>
			<div class="mt-2 grid grid-cols-3 gap-2 text-[length:var(--cal-stage-set-position-selection-text)]" style="color: var(--color-tron-text-secondary)">
				<label>x <input type="number" step="0.01" bind:value={setX} class="mt-0.5 w-full rounded border border-[var(--color-tron-border)] bg-black/30 px-1 py-1 font-mono" style="color: var(--color-tron-text)" /></label>
				<label>y <input type="number" step="0.01" bind:value={setY} class="mt-0.5 w-full rounded border border-[var(--color-tron-border)] bg-black/30 px-1 py-1 font-mono" style="color: var(--color-tron-text)" /></label>
				<label>z <input type="number" step="0.01" bind:value={setZ} class="mt-0.5 w-full rounded border border-[var(--color-tron-border)] bg-black/30 px-1 py-1 font-mono" style="color: var(--color-tron-text)" /></label>
			</div>
			<button type="button" onclick={applyAbsolute} disabled={busy || selCount === 0 || !taught} class="mt-2 w-full rounded border border-green-500/50 bg-green-900/20 px-3 py-2 text-[length:var(--cal-stage-set-position-selection-button)] font-bold text-green-300 hover:bg-green-900/30 disabled:opacity-40">
				{selCount === 0 ? `Select One Or More ${spec.wells}` : selCount === 1 ? `Set ${anchor} To This Position` : `Move ${selCount} ${spec.wells} (Anchor ${anchor})`}
			</button>
		</section>
		<section class="mb-3 break-inside-avoid rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] p-3">
			<h2 class="text-[length:var(--cal-stage-align-selection-anchor-heading)] font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">Align Selection → Anchor {spec.well}</h2>
			<div class="mt-1 text-[length:var(--cal-stage-align-selection-anchor-value)] font-mono" style="color: var(--color-tron-text-secondary)">{anchor && selCount >= 2 ? `Anchor: ${anchor} (correction ${wellByName.get(anchor)?.offset.dx ?? 0}, ${wellByName.get(anchor)?.offset.dy ?? 0}) — ${selCount - 1} other hole(s) selected` : `Select ${spec.wells} · Anchor Last`}</div>
			<button type="button" onclick={alignSelectionToAnchor} disabled={busy || selCount < 2 || !taught} class="mt-2 w-full rounded border border-cyan-500/50 bg-cyan-900/20 px-3 py-2 text-[length:var(--cal-stage-align-selection-anchor-button)] font-bold text-cyan-300 hover:bg-cyan-900/30 disabled:opacity-40">
				{selCount < 2 ? `Select ${spec.wells} And An Anchor` : `⌗ Align ${selCount - 1} ${spec.wells} To ${anchor}`}
			</button>
		</section>
	</div>


	<!-- History -->
	{#if calibration?.edits?.length}
		<section class="rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] p-3">
			<div class="flex items-center justify-between gap-2">
				<h2 class="text-[length:var(--cal-stage-recent-edits-heading)] font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">Recent Edits</h2>
				<button
					type="button"
					onclick={() => setEditsHidden(!editsHidden)}
					class="min-h-[36px] rounded border px-3 text-[length:var(--cal-stage-recent-edits-button)]"
					style="border-color: var(--color-tron-cyan); color: var(--color-tron-cyan)"
					aria-expanded={!editsHidden}
				>
					{editsHidden ? 'Show' : 'Hide'}
				</button>
			</div>
			{#if !editsHidden}
			<div class="mt-2 overflow-x-auto">
				<table class="w-full text-left text-[length:var(--cal-stage-recent-edits-table)]">
					<thead style="color: var(--color-tron-text-secondary)"><tr><th class="px-2 py-1">{spec.well}</th><th class="px-2 py-1">Δ (x,y,z)</th><th class="px-2 py-1">After</th><th class="px-2 py-1">What</th><th class="px-2 py-1">By</th><th class="px-2 py-1">When</th></tr></thead>
					<tbody style="color: var(--color-tron-text)">
						{#each calibration.edits as h (h._id)}
							<tr class="border-t border-[var(--color-tron-border)]">
								<td class="px-2 py-1 font-mono">{h.wellName}</td>
								<td class="px-2 py-1 font-mono">{h.delta.x}, {h.delta.y}, {h.delta.z}</td>
								<td class="px-2 py-1 font-mono">{h.after.x.toFixed(2)}, {h.after.y.toFixed(2)}, {h.after.z.toFixed(2)}</td>
								<td class="px-2 py-1" style="color: var(--color-tron-text-secondary)">{h.label ?? ''}</td>
								<td class="px-2 py-1">{h.by ?? ''}</td>
								<td class="px-2 py-1" style="color: var(--color-tron-text-secondary)">{when(h.at)}</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
			{/if}
		</section>
	{/if}
</div>

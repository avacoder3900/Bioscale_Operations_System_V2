/**
 * The happens-before graph over both tracks (STEP-PROGRAM-1 §11 "signals",
 * "vars", "collision"). Exported for other builders (the compiler's Safe Travel
 * Height proof, the Teach page) — pure, no I/O.
 *
 * Nodes are every step on both tracks, both branches of every ifDecision
 * included, plus one virtual JOIN node after each ifDecision. Edges are
 * program order (into a branch from its ifDecision, from each branch's last
 * step into the join) and signal → waitFor (every step that emits the name).
 *
 * The decision of a cart is only known at run time, so every node carries a
 * GUARD: the cart decisions its branch needs ({2:'fill'}). A scenario is one
 * decision per cart; a node runs in the scenarios its guard allows.
 *
 * mustBefore(v) is computed over the whole graph in topological order:
 *   X ∈ mustBefore(v)  ⇔  in EVERY scenario where both X and v run, X has
 *                          completed before v starts.
 * (At a join, X must be before the end of each branch that X can run with; at
 * a waitFor, X must be before every emitter that can run with X and the wait.)
 * This is what "neither happens before the other" means for the collision rule:
 * two nodes are concurrent when some scenario runs both and neither is in the
 * other's mustBefore. It is sound (it never claims an order that some scenario
 * breaks); it can be conservative when a waitFor's signal is not emitted on
 * every path, which the checker reports separately (signals.matched).
 */
import type { Step, TrackName } from '../types';

export type Decision = 'fill' | 'skip';
export type Guard = Readonly<Record<number, Decision>>;

export interface HbNode {
	idx: number;
	/** The step, or the ifDecision this join closes. */
	step: Step;
	track: TrackName;
	kind: 'step' | 'join';
	guard: Guard;
	/** A branch whose guard contradicts itself (the same cart both ways): never runs. */
	dead: boolean;
}

export interface HbGraph {
	nodes: HbNode[];
	/** Program-order predecessor (steps only; a join's preds are in joins). */
	progPred: (number | null)[];
	joins: Map<number, { cart: number; ifIdx: number; fillExit: number; skipExit: number }>;
	/** waitFor node → emitter nodes of the same name (any track). */
	emitters: Map<number, number[]>;
	/** Signal name → emitter nodes. */
	signalsByName: Map<string, number[]>;
	byStepId: Map<string, number[]>;
	/** Topological order; nodes on a cycle (and after one) are missing. */
	order: number[];
	/** Nodes that could not be ordered (a deadlock); empty when acyclic. */
	cyclic: number[];
	mustBefore: Bitset[];
}

// ── bitset ──────────────────────────────────────────────────────────────────

export class Bitset {
	readonly w: Uint32Array;
	constructor(n: number) {
		this.w = new Uint32Array((n + 31) >>> 5);
	}
	has(i: number): boolean {
		return (this.w[i >>> 5] & (1 << (i & 31))) !== 0;
	}
	add(i: number): this {
		this.w[i >>> 5] |= 1 << (i & 31);
		return this;
	}
	or(o: Bitset): this {
		for (let k = 0; k < this.w.length; k++) this.w[k] |= o.w[k];
		return this;
	}
	and(o: Bitset): this {
		for (let k = 0; k < this.w.length; k++) this.w[k] &= o.w[k];
		return this;
	}
	fill(): this {
		this.w.fill(0xffffffff);
		return this;
	}
	clone(): Bitset {
		const b = new Bitset(this.w.length * 32);
		b.w.set(this.w);
		return b;
	}
}

// ── guards ──────────────────────────────────────────────────────────────────

export function guardsCompatible(a: Guard, b: Guard): boolean {
	for (const k of Object.keys(a)) {
		const v = b[Number(k)];
		if (v !== undefined && v !== a[Number(k)]) return false;
	}
	return true;
}

export function mergeGuards(a: Guard, b: Guard): Guard | null {
	if (!guardsCompatible(a, b)) return null;
	return { ...a, ...b };
}

/**
 * Every scenario that satisfies `target` satisfies at least one of `options`.
 * Exact by enumeration over the carts the options name (up to 16; beyond that
 * it answers false, the safe side).
 */
export function guardCovered(target: Guard, options: Guard[]): boolean {
	const live = options.filter((o) => guardsCompatible(o, target));
	if (!live.length) return false;
	if (live.some((o) => Object.keys(o).every((k) => target[Number(k)] === o[Number(k)]))) return true;
	const free = [...new Set(live.flatMap((o) => Object.keys(o).map(Number)))].filter((c) => target[c] === undefined);
	if (free.length > 16) return false;
	for (let m = 0; m < 1 << free.length; m++) {
		const s: Record<number, Decision> = { ...target };
		free.forEach((c, i) => (s[c] = m & (1 << i) ? 'fill' : 'skip'));
		if (!live.some((o) => Object.keys(o).every((k) => s[Number(k)] === o[Number(k)]))) return false;
	}
	return true;
}

// ── graph ───────────────────────────────────────────────────────────────────

export function buildHbGraph(tracks: { ot2: Step[]; arm: Step[] }): HbGraph {
	const nodes: HbNode[] = [];
	const progPred: (number | null)[] = [];
	const joins: HbGraph['joins'] = new Map();
	const byStepId = new Map<string, number[]>();

	const add = (step: Step, track: TrackName, kind: 'step' | 'join', guard: Guard, dead: boolean, pred: number | null) => {
		const idx = nodes.length;
		nodes.push({ idx, step, track, kind, guard, dead });
		progPred.push(kind === 'join' ? null : pred);
		if (kind === 'step') byStepId.set(step.id, [...(byStepId.get(step.id) ?? []), idx]);
		return idx;
	};

	const seq = (steps: Step[], track: TrackName, guard: Guard, dead: boolean, entry: number | null): number | null => {
		let prev = entry;
		for (const s of steps) {
			const idx = add(s, track, 'step', guard, dead, prev);
			if (s.type === 'ifDecision') {
				const gf = mergeGuards(guard, { [s.cart]: 'fill' });
				const gs = mergeGuards(guard, { [s.cart]: 'skip' });
				const fillExit = seq(s.fill ?? [], track, gf ?? { ...guard }, dead || !gf, idx) ?? idx;
				const skipExit = seq(s.skip ?? [], track, gs ?? { ...guard }, dead || !gs, idx) ?? idx;
				const j = add(s, track, 'join', guard, dead, null);
				joins.set(j, { cart: s.cart, ifIdx: idx, fillExit, skipExit });
				prev = j;
			} else prev = idx;
		}
		return prev;
	};
	seq(tracks.ot2 ?? [], 'ot2', {}, false, null);
	seq(tracks.arm ?? [], 'arm', {}, false, null);

	const n = nodes.length;
	const signalsByName = new Map<string, number[]>();
	for (const nd of nodes) {
		if (nd.kind === 'step' && nd.step.type === 'signal') {
			signalsByName.set(nd.step.name, [...(signalsByName.get(nd.step.name) ?? []), nd.idx]);
		}
	}
	const emitters = new Map<number, number[]>();
	for (const nd of nodes) {
		if (nd.kind === 'step' && nd.step.type === 'waitFor') emitters.set(nd.idx, signalsByName.get(nd.step.name) ?? []);
	}

	// all edges, for the topological order
	const succ: number[][] = Array.from({ length: n }, () => []);
	const indeg = new Array<number>(n).fill(0);
	const edge = (a: number, b: number) => {
		succ[a].push(b);
		indeg[b] += 1;
	};
	for (let v = 0; v < n; v++) {
		const p = progPred[v];
		if (p !== null) edge(p, v);
	}
	for (const [j, info] of joins) {
		edge(info.fillExit, j);
		if (info.skipExit !== info.fillExit) edge(info.skipExit, j);
	}
	for (const [w, es] of emitters) for (const e of es) edge(e, w);

	const order: number[] = [];
	const q: number[] = [];
	for (let v = 0; v < n; v++) if (indeg[v] === 0) q.push(v);
	while (q.length) {
		const v = q.shift() as number;
		order.push(v);
		for (const s of succ[v]) if (--indeg[s] === 0) q.push(s);
	}
	const placed = new Set(order);
	const cyclic = nodes.map((x) => x.idx).filter((i) => !placed.has(i));

	// guard → nodes that cannot run in any scenario satisfying it
	const incompatCache = new Map<string, Bitset>();
	const incompat = (g: Guard): Bitset => {
		const key = JSON.stringify(Object.entries(g).sort());
		let b = incompatCache.get(key);
		if (!b) {
			b = new Bitset(n);
			for (const nd of nodes) if (nd.dead || !guardsCompatible(nd.guard, g)) b.add(nd.idx);
			incompatCache.set(key, b);
		}
		return b;
	};

	const mustBefore: Bitset[] = Array.from({ length: n }, () => new Bitset(n));
	for (const v of order) {
		const nd = nodes[v];
		const F = mustBefore[v];
		const j = joins.get(v);
		if (j) {
			let acc: Bitset | null = null;
			for (const [b, exit] of [['fill', j.fillExit], ['skip', j.skipExit]] as const) {
				const g = mergeGuards(nd.guard, { [j.cart]: b });
				const t = mustBefore[exit].clone().add(exit);
				t.or(g ? incompat(g) : new Bitset(n).fill());
				acc = acc ? acc.and(t) : t;
			}
			if (acc) F.or(acc);
		} else {
			const p = progPred[v];
			if (p !== null) F.or(mustBefore[p]).add(p);
		}
		const es = emitters.get(v);
		if (es && es.length) {
			let acc: Bitset | null = null;
			for (const e of es) {
				const g = mergeGuards(nd.guard, nodes[e].guard);
				if (!g || nodes[e].dead) continue; // this emitter never runs with the wait
				const t = mustBefore[e].clone().add(e).or(incompat(g));
				acc = acc ? acc.and(t) : t;
			}
			if (acc) F.or(acc);
		}
	}

	return { nodes, progPred, joins, emitters, signalsByName, byStepId, order, cyclic, mustBefore };
}

/** a has completed before b starts in every scenario that runs both. */
export function happensBefore(g: HbGraph, a: number, b: number): boolean {
	return g.mustBefore[b].has(a);
}

/**
 * a has completed before b STARTS in every scenario that runs both. For most
 * nodes that is happensBefore. A waitFor is the exception: it starts when the
 * step before it on its track completes and lasts until the signal, so
 * mustBefore(waitFor), which includes the signal's emitter and everything
 * before it, only says what completed before the wait ENDED. What completed
 * before it started is what completed before its program-order predecessor.
 */
export function doneBeforeStart(g: HbGraph, a: number, b: number): boolean {
	const B = g.nodes[b];
	if (B.kind === 'step' && B.step.type === 'waitFor') {
		const p = g.progPred[b];
		return p !== null && (p === a || g.mustBefore[p].has(a));
	}
	return happensBefore(g, a, b);
}

/**
 * The time spans of a and b can overlap in some scenario that runs both, a
 * waitFor counting from when its track reaches it (see doneBeforeStart). This
 * is the collision rule's "concurrent": an OT-2 that waits low over the stage
 * stays there while the arm plays the step that sends its signal.
 */
export function mayOverlap(g: HbGraph, a: number, b: number): boolean {
	const A = g.nodes[a];
	const B = g.nodes[b];
	if (A.dead || B.dead || !guardsCompatible(A.guard, B.guard)) return false;
	return !doneBeforeStart(g, a, b) && !doneBeforeStart(g, b, a);
}

/** Some scenario runs both and neither is ordered before the other. */
export function concurrent(g: HbGraph, a: number, b: number): boolean {
	const A = g.nodes[a];
	const B = g.nodes[b];
	if (A.dead || B.dead || !guardsCompatible(A.guard, B.guard)) return false;
	return !happensBefore(g, a, b) && !happensBefore(g, b, a);
}

/** Convenience by step id (first occurrence). */
export function stepsConcurrent(g: HbGraph, aId: string, bId: string): boolean {
	const a = g.byStepId.get(aId)?.[0];
	const b = g.byStepId.get(bId)?.[0];
	if (a === undefined || b === undefined) return false;
	return concurrent(g, a, b);
}

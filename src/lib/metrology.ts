/**
 * Metrology tool — shared between the page and the server.
 * Firmware contract: SPU firmware v109+ METROLOGY section ("metro" function, "metro_status").
 * Every position here is real micrometres; $lib/server/metrology converts to firmware um.
 */

export type Axis = 'x' | 'y';

export interface PathPoint {
	label: string;
	x: number;
	y: number;
}

export interface GridSpec {
	x0: number;
	x1: number;
	dx: number;
	y0: number;
	y1: number;
	dy: number;
}

export interface AxisStatus {
	pos: number;
	homed: boolean;
	limit: boolean;
	/** Where the counter said the stage was when the last homing began. */
	homeExpected: number;
	/** Travel that homing really needed to reach the switch. */
	homeMeasured: number;
	travelMax: number;
	moving: boolean;
}

export interface MetroStatus {
	firmware: number;
	role: 'none' | 'follower' | 'master';
	link: boolean;
	peer: string;
	seq: number;
	done: number;
	busy: boolean;
	err: number;
	errText: string | null;
	op: string;
	stepDelayUs: number;
	x: AxisStatus | null;
	y: AxisStatus | null;
}

export const MAX_PATH_POINTS = 5000;

/** Grid as row-by-row in Y (Y moves once per row, X steps across it). */
export function expandGrid(g: GridSpec): PathPoint[] {
	const out: PathPoint[] = [];
	if (!(g.dx > 0) || !(g.dy > 0) || g.x1 < g.x0 || g.y1 < g.y0) return out;
	let row = 0;
	for (let y = g.y0; y <= g.y1 + 1e-9; y += g.dy, row++) {
		let col = 0;
		for (let x = g.x0; x <= g.x1 + 1e-9; x += g.dx, col++) {
			out.push({ label: `R${row + 1}C${col + 1}`, x: Math.round(x), y: Math.round(y) });
			if (out.length > MAX_PATH_POINTS) return out;
		}
	}
	return out;
}

export function expandProgram(p: { kind: string; grid?: GridSpec; points?: PathPoint[] }): PathPoint[] {
	if (p.kind === 'grid' && p.grid) return expandGrid(p.grid);
	return (p.points ?? []).map((pt, i) => ({ label: pt.label || `P${i + 1}`, x: pt.x, y: pt.y }));
}

/** METRO_ERR_* from metro_status.err. */
export const METRO_ERRORS: Record<number, string> = {
	1: 'Axis Not Homed',
	2: 'Out Of Travel Range',
	3: 'Stopped',
	4: 'Limit Switch Stopped The Move',
	5: 'Bad Command',
	6: 'Y Board Did Not Answer',
	7: 'Y Link Down',
	8: 'Y Ended At The Wrong Position',
	9: 'No Y Board Found'
};

/** Return codes of the "metro" function. */
export const METRO_RETURNS: Record<number, string> = {
	[-1]: 'Bad Command',
	[-2]: 'Busy',
	[-3]: 'Wrong Board For That Axis',
	[-4]: 'Y Link Down'
};

// ---- laser ----

export interface LaserConfig {
	mmAt4mA: number | null;
	mmAt20mA: number | null;
	zeroMm: number;
	samples: number;
}

export interface LaserReading {
	/** Mean loop current of the burst. */
	mA: number;
	/** Standard deviation of the burst, mA. */
	sdMa: number;
	n: number;
	/** Distance, when the tool has a span set. */
	mm: number | null;
	sdMm: number | null;
	/** Below 3.8 mA: the sensor is in alarm (no target in range) or the loop is open. */
	fault: boolean;
	at: string;
}

export const LASER_FAULT_BELOW_MA = 3.8;
/** A reading older than this is not live. */
export const LASER_STALE_MS = 8000;

export function laserMm(cfg: LaserConfig | null | undefined, mA: number): number | null {
	const a = cfg?.mmAt4mA;
	const b = cfg?.mmAt20mA;
	if (typeof a !== 'number' || typeof b !== 'number' || a === b) return null;
	return a + ((mA - 4) / 16) * (b - a) - (Number(cfg?.zeroMm) || 0);
}

/** mm per mA, for turning a burst's spread into distance. */
export function laserMmPerMa(cfg: LaserConfig | null | undefined): number | null {
	const a = cfg?.mmAt4mA;
	const b = cfg?.mmAt20mA;
	if (typeof a !== 'number' || typeof b !== 'number' || a === b) return null;
	return Math.abs(b - a) / 16;
}

export interface ValueStats {
	n: number;
	min: number;
	max: number;
	range: number;
	mean: number;
	sd: number;
}

export function valueStats(values: (number | null | undefined)[]): ValueStats | null {
	const v = values.filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
	if (!v.length) return null;
	const min = Math.min(...v);
	const max = Math.max(...v);
	const mean = v.reduce((s, x) => s + x, 0) / v.length;
	const sd = v.length > 1 ? Math.sqrt(v.reduce((s, x) => s + (x - mean) ** 2, 0) / (v.length - 1)) : 0;
	return { n: v.length, min, max, range: max - min, mean, sd };
}

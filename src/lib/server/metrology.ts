/**
 * Metrology tool <-> SPU firmware (v109+ METROLOGY section).
 *
 *   function "metro"        role,follower | role,master[,<name>] | role,none | home,x|y |
 *                           move,x|y,<um> | jog,x|y,<um> | xy,<x>,<y> | pos,y | speed,<us> |
 *                           travel,x|y,<um> | sleep | stop
 *                           -> seq (>0) queued | 0 applied | -1 bad | -2 busy | -3 wrong role | -4 no link
 *   variable "metro_status" {"v":1,"fw","role","link","peer","seq","done","busy","err","op","spd",
 *                            "x":{pos,homed,lim,he,hm,max,moving}|null,"y":{...}|null}
 *
 * The X board (on the tool PCB) is the BLE master and reports both axes once linked. Calibration
 * lives in BIMS: firmware_um = real_um / scale, and status comes back as real um.
 */
import { callFunction, getDevice, getVariable } from '$lib/server/particle';
import { METRO_ERRORS, type Axis, type AxisStatus, type MetroStatus } from '$lib/metrology';

export interface ToolCalibration {
	x: { scale: number; travelMaxUm: number };
	y: { scale: number; travelMaxUm: number };
	stepDelayUs: number;
	settleMs: number;
}

export interface ToolDevices {
	xDevice: { deviceId: string };
	yDevice: { deviceId: string };
	calibration: ToolCalibration;
}

const FIRMWARE_MAX_UM = 45000;
const STEP_UM = 50;

function scaleOf(cal: ToolCalibration, axis: Axis): number {
	const s = Number(cal?.[axis]?.scale);
	return Number.isFinite(s) && s > 0 ? s : 1;
}

export function toFirmwareUm(cal: ToolCalibration, axis: Axis, realUm: number): number {
	return Math.round(realUm / scaleOf(cal, axis));
}

export function toRealUm(cal: ToolCalibration, axis: Axis, fwUm: number): number {
	return Math.round(fwUm * scaleOf(cal, axis));
}

/** Largest real position the axis may be sent to: the soft limit, never past firmware travel. */
export function travelLimit(cal: ToolCalibration, axis: Axis): number {
	const fwCap = toRealUm(cal, axis, FIRMWARE_MAX_UM);
	const soft = Number(cal?.[axis]?.travelMaxUm);
	return Number.isFinite(soft) && soft > 0 ? Math.min(soft, fwCap) : fwCap;
}

function parseAxis(j: any, cal: ToolCalibration, axis: Axis): AxisStatus | null {
	if (!j || typeof j !== 'object') return null;
	return {
		pos: toRealUm(cal, axis, Number(j.pos) || 0),
		homed: j.homed === 1,
		limit: j.lim === 1,
		homeExpected: toRealUm(cal, axis, Number(j.he) || 0),
		homeMeasured: toRealUm(cal, axis, Number(j.hm) || 0),
		travelMax: toRealUm(cal, axis, Number(j.max) || 0),
		moving: j.moving === 1
	};
}

export function parseMetroStatus(raw: unknown, cal: ToolCalibration): MetroStatus | null {
	if (typeof raw !== 'string') return null;
	let j: any;
	try {
		j = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!j || typeof j.v !== 'number') return null;
	const err = Number(j.err) || 0;
	return {
		firmware: Number(j.fw) || 0,
		role: j.role === 'master' || j.role === 'follower' ? j.role : 'none',
		link: j.link === 1,
		peer: String(j.peer ?? ''),
		seq: Number(j.seq) || 0,
		done: Number(j.done) || 0,
		busy: j.busy === 1,
		err,
		errText: err ? (METRO_ERRORS[err] ?? `Error ${err}`) : null,
		op: String(j.op ?? ''),
		stepDelayUs: Number(j.spd) || 0,
		x: parseAxis(j.x, cal, 'x'),
		y: parseAxis(j.y, cal, 'y')
	};
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface BoardRead {
	online: boolean;
	status: MetroStatus | null;
	/** metro_status missing: the board is not on metrology firmware. */
	supported: boolean | null;
	error: string | null;
}

export async function readBoard(deviceId: string, cal: ToolCalibration): Promise<BoardRead> {
	if (!deviceId) return { online: false, status: null, supported: null, error: 'No device set' };
	let online = false;
	try {
		const d = await getDevice(deviceId);
		online = !!(d.online ?? d.connected);
	} catch (e) {
		return { online: false, status: null, supported: null, error: msg(e) };
	}
	if (!online) return { online, status: null, supported: null, error: null };
	try {
		const v = await getVariable(deviceId, 'metro_status');
		const status = parseMetroStatus(v?.result, cal);
		return { online, status, supported: !!status, error: status ? null : 'Unreadable metro_status' };
	} catch (e) {
		const m = msg(e);
		// Particle answers an unknown variable with "Variable not found"
		return { online, status: null, supported: /not found/i.test(m) ? false : null, error: m };
	}
}

export async function sendMetro(deviceId: string, cmd: string): Promise<number> {
	const r = await callFunction(deviceId, 'metro', cmd);
	return Number(r?.return_value);
}

export type MotionRequest =
	| { op: 'home'; axis: Axis }
	| { op: 'move'; axis: Axis; um: number }
	| { op: 'jog'; axis: Axis; um: number }
	| { op: 'xy'; x: number; y: number }
	| { op: 'pos' }
	| { op: 'sleep' }
	| { op: 'stop' };

const isAxis = (a: unknown): a is Axis => a === 'x' || a === 'y';
const isNum = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);

/** Validate a motion request from the page. Returns the request or an error message. */
export function parseMotion(body: any): MotionRequest | string {
	switch (body?.op) {
		case 'home':
			return isAxis(body.axis) ? { op: 'home', axis: body.axis } : 'Axis must be x or y';
		case 'move':
		case 'jog':
			if (!isAxis(body.axis)) return 'Axis must be x or y';
			if (!isNum(body.um)) return 'Distance must be a number';
			return { op: body.op, axis: body.axis, um: body.um };
		case 'xy':
			return isNum(body.x) && isNum(body.y) ? { op: 'xy', x: body.x, y: body.y } : 'x and y must be numbers';
		case 'pos':
		case 'sleep':
		case 'stop':
			return { op: body.op };
		default:
			return 'Unknown motion';
	}
}

function checkRange(cal: ToolCalibration, axis: Axis, realUm: number): string | null {
	const max = travelLimit(cal, axis);
	if (realUm < 0 || realUm > max) return `${axis.toUpperCase()} ${realUm} um is outside 0–${max} um`;
	return null;
}

/**
 * Turn a validated request into the firmware command. Jogs are checked against the last known
 * position so a jog past the soft limit is refused here rather than by the board.
 */
export function motionCommand(m: MotionRequest, cal: ToolCalibration, known?: MetroStatus | null): string | { error: string } {
	switch (m.op) {
		case 'home':
			return `home,${m.axis}`;
		case 'move': {
			const e = checkRange(cal, m.axis, m.um);
			return e ? { error: e } : `move,${m.axis},${toFirmwareUm(cal, m.axis, m.um)}`;
		}
		case 'jog': {
			const cur = known?.[m.axis]?.pos;
			if (typeof cur === 'number') {
				const e = checkRange(cal, m.axis, cur + m.um);
				if (e) return { error: e };
			}
			return `jog,${m.axis},${toFirmwareUm(cal, m.axis, m.um)}`;
		}
		case 'xy': {
			const e = checkRange(cal, 'x', m.x) ?? checkRange(cal, 'y', m.y);
			return e ? { error: e } : `xy,${toFirmwareUm(cal, 'x', m.x)},${toFirmwareUm(cal, 'y', m.y)}`;
		}
		case 'pos':
			return 'pos,y';
		case 'sleep':
			return 'sleep';
		case 'stop':
			return 'stop';
	}
}

/** The follower's advertised name is MetroY-<last 6 of its device id>. */
export function followerNameTail(yDeviceId: string): string {
	return yDeviceId.trim().toLowerCase().slice(-6);
}

/** Step 1 of connect: make the Y board a follower. Returns its "metro" return value. */
export async function startFollower(tool: ToolDevices): Promise<number> {
	return sendMetro(tool.yDevice.deviceId, 'role,follower');
}

/** Step 2 of connect: make the X board the master of that follower. Returns seq or error code. */
export async function startMaster(tool: ToolDevices): Promise<number> {
	return sendMetro(tool.xDevice.deviceId, `role,master,metroy-${followerNameTail(tool.yDevice.deviceId)}`);
}

/** After the link is up: push speed and soft travel limits (firmware um). */
export async function pushSettings(tool: ToolDevices): Promise<string[]> {
	const cal = tool.calibration;
	const problems: string[] = [];
	const cmds = [
		`speed,${Math.max(200, Math.round(Number(cal.stepDelayUs) || 1200))}`,
		`travel,x,${Math.min(FIRMWARE_MAX_UM, toFirmwareUm(cal, 'x', travelLimit(cal, 'x')))}`,
		`travel,y,${Math.min(FIRMWARE_MAX_UM, toFirmwareUm(cal, 'y', travelLimit(cal, 'y')))}`
	];
	for (const c of cmds) {
		const r = await sendMetro(tool.xDevice.deviceId, c);
		if (r !== 0) problems.push(`${c} -> ${r}`);
	}
	return problems;
}

/** Round a real position to what the axis can actually reach (one firmware step). */
export function snapToStep(cal: ToolCalibration, axis: Axis, realUm: number): number {
	return toRealUm(cal, axis, Math.round(toFirmwareUm(cal, axis, realUm) / STEP_UM) * STEP_UM);
}

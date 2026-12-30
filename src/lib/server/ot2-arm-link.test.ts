import { beforeEach, describe, expect, it, vi } from 'vitest';

const raw = vi.fn();
// Each Set's client records which Pi it is (null = the default Set) before the shared fake.
const pis: (string | null)[] = [];
vi.mock('./robot-arm-client', () => ({
	armClientFor: (set?: { _id: string } | null) => ({
		fetchRaw: (...a: unknown[]) => {
			pis.push(set ? set._id : null);
			return raw(...a);
		}
	})
}));
const set2 = { _id: 'set2', number: 2, opentron: { robotId: 'r14' }, armPi: { deviceId: 'pi-2' } };
vi.mock('./robot-arm-set', () => ({
	setStamp: async () => ({}),
	setForRobot: async (robotId?: string | null) => (robotId === 'r14' ? set2 : null),
	setKeys: (set: { _id: string } | null) => ({ settingsId: set ? set._id : 'default' })
}));
vi.mock('./db/connection', () => ({ connectDB: async () => undefined }));
vi.mock('./db/models', () => ({
	ArmWaxFillSettings: { findById: () => ({ select: () => ({ lean: async () => ({ useArmLink: true }) }) }) },
	RobotArmMove: { create: async () => undefined }
}));
const queue = vi.fn(async () => new Response('{"queue":true}', { status: 200 }));
vi.mock('./opentrons/proxy', () => ({ robotGet: queue, robotPost: queue, robotDelete: queue }));

const { ot2ViaArm, armLinkStatus } = await import('./ot2-arm-link');

const link = { active: 'cable', cable: { addr: 'x', up: true, rtt_ms: 2, error: null }, lan: { addr: null, up: false, rtt_ms: null, error: null }, robot: { name: 'OT2CEP20200217B07', serial: null }, self: { cable: '169.254.42.1', lan: null }, port: 31950 };
const res = (status: number, body: unknown, headers: Record<string, string> = {}) => ({ status, ok: status < 400, headers: new Headers(headers), text: JSON.stringify(body) });
const robot = { _id: 'r1', name: 'Robot 3 B07' };

describe('ot2ViaArm', () => {
	beforeEach(async () => {
		raw.mockReset();
		queue.mockClear();
		raw.mockResolvedValueOnce(res(200, link));
		await armLinkStatus({ fresh: true });
	});

	it('caps timeout_s at the 60 the Pi accepts (Home Gantry asks for 80)', async () => {
		raw.mockResolvedValueOnce(res(200, { ok: true }, { 'x-ot2-link': 'cable', 'x-ot2-ms': '20' }));
		const r = await ot2ViaArm(robot, 'POST', '/robot/home', { target: 'robot' }, { timeoutMs: 80_000 });
		expect(r?.status).toBe(200);
		expect(String(raw.mock.calls[1][0])).toBe('/ot2/api/robot/home?timeout_s=60');
		expect(queue).not.toHaveBeenCalled();
	});

	it('returns null (the caller then uses the queue) when the Pi itself refuses (no link header)', async () => {
		raw.mockResolvedValueOnce(res(422, { detail: 'bad' }));
		expect(await ot2ViaArm(robot, 'POST', '/robot/home', { target: 'robot' })).toBeNull();
	});

	it('sends a multipart body as-is with its content type', async () => {
		raw.mockResolvedValueOnce(res(201, { data: { id: 'p1' } }, { 'x-ot2-link': 'cable', 'x-ot2-ms': '900' }));
		const bytes = new Uint8Array([1, 2, 3]);
		const r = await ot2ViaArm(robot, 'POST', '/protocols', undefined, { rawBody: bytes, contentType: 'multipart/form-data; boundary=x' });
		expect(r?.status).toBe(201);
		expect(raw.mock.calls[1][1]).toMatchObject({ rawBody: bytes, contentType: 'multipart/form-data; boundary=x' });
	});

	it("passes the robot's own error through (link header present)", async () => {
		raw.mockResolvedValueOnce(res(409, { message: 'busy' }, { 'x-ot2-link': 'cable', 'x-ot2-ms': '5' }));
		const r = await ot2ViaArm(robot, 'POST', '/runs/1/actions', { data: { actionType: 'play' } });
		expect(r?.status).toBe(409);
		expect(queue).not.toHaveBeenCalled();
	});
});

describe('a robot in Set 2 (Robot Arm Sets, 2026-12-10)', () => {
	it("goes through Set 2's Pi, with its own link cache; a robot in no Set keeps the default Pi", async () => {
		raw.mockReset();
		pis.length = 0;
		const b14 = { _id: 'r14', name: 'Robot 4 B14' };
		const linkB14 = { ...link, robot: { name: 'OT2CEP20210101B14', serial: null } };
		raw.mockResolvedValueOnce(res(200, linkB14));
		raw.mockResolvedValueOnce(res(200, { ok: true }, { 'x-ot2-link': 'cable', 'x-ot2-ms': '5' }));
		expect((await ot2ViaArm(b14, 'GET', '/health'))?.status).toBe(200);
		expect(pis).toEqual(['set2', 'set2']);
		// The default Pi's cached link (B07) was not overwritten by Set 2's read.
		raw.mockResolvedValueOnce(res(200, { ok: true }, { 'x-ot2-link': 'cable', 'x-ot2-ms': '5' }));
		expect((await ot2ViaArm(robot, 'GET', '/health'))?.status).toBe(200);
		expect(pis).toEqual(['set2', 'set2', null]);
	});
});

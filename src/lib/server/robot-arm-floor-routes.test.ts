import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createServer, type Server } from 'node:net';

const { mockEnv } = vi.hoisted(() => ({ mockEnv: {} as Record<string, string | undefined> }));
vi.mock('$env/dynamic/private', () => ({ env: mockEnv }));

import {
	clearLanHealth,
	floorLanUrl,
	isFloorServer,
	lanOrigin,
	lanProbe,
	lanReachable,
	markLanDown,
	LAN_DOWN_MS,
	LAN_UP_MS
} from './robot-arm-floor-routes';

const realProbe = lanProbe.connect;

beforeEach(() => {
	for (const k of Object.keys(mockEnv)) delete mockEnv[k];
	clearLanHealth();
	lanProbe.connect = realProbe;
	vi.useRealTimers();
});

describe('isFloorServer', () => {
	it('is off by default', () => {
		expect(isFloorServer()).toBe(false);
	});
	it('is on with BIMS_ROLE=floor', () => {
		mockEnv.BIMS_ROLE = ' Floor ';
		expect(isFloorServer()).toBe(true);
	});
	it('is never on Vercel', () => {
		mockEnv.BIMS_ROLE = 'floor';
		mockEnv.VERCEL = '1';
		expect(isFloorServer()).toBe(false);
	});
	it('ignores any other role', () => {
		mockEnv.BIMS_ROLE = 'cloud';
		expect(isFloorServer()).toBe(false);
	});
});

describe('lanOrigin / floorLanUrl', () => {
	it.each([
		['http://10.42.0.11:8000/', 'http://10.42.0.11:8000'],
		['  http://10.42.0.11:8000  ', 'http://10.42.0.11:8000'],
		['https://arm-pi-2.local', 'https://arm-pi-2.local'],
		['10.42.0.11:8000', null],
		['ftp://10.42.0.11', null],
		['', null],
		[null, null]
	])('%s -> %s', (raw, want) => {
		expect(lanOrigin(raw)).toBe(want);
	});
	it('gives the LAN only on the floor server', () => {
		expect(floorLanUrl('http://10.42.0.11:8000')).toBeNull();
		mockEnv.BIMS_ROLE = 'floor';
		expect(floorLanUrl('http://10.42.0.11:8000')).toBe('http://10.42.0.11:8000');
	});
});

describe('lanReachable', () => {
	it('remembers up for LAN_UP_MS and down for LAN_DOWN_MS', async () => {
		vi.useFakeTimers();
		const probe = vi.fn(async () => true);
		lanProbe.connect = probe;
		const lan = 'http://10.42.0.11:8000';
		expect(await lanReachable(lan)).toBe(true);
		expect(await lanReachable(lan)).toBe(true);
		expect(probe).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(LAN_UP_MS + 1);
		probe.mockImplementation(async () => false);
		expect(await lanReachable(lan)).toBe(false);
		vi.advanceTimersByTime(LAN_DOWN_MS - 1000);
		expect(await lanReachable(lan)).toBe(false);
		expect(probe).toHaveBeenCalledTimes(2);
		vi.advanceTimersByTime(2000);
		probe.mockImplementation(async () => true);
		expect(await lanReachable(lan)).toBe(true);
	});

	it('markLanDown overrides a remembered up', async () => {
		lanProbe.connect = async () => true;
		const lan = 'http://10.42.0.12:8000';
		expect(await lanReachable(lan)).toBe(true);
		markLanDown(lan);
		expect(await lanReachable(lan)).toBe(false);
	});

	it('a probe that throws counts as down', async () => {
		lanProbe.connect = async () => {
			throw new Error('boom');
		};
		expect(await lanReachable('http://10.42.0.13:8000')).toBe(false);
	});
});

describe('the TCP probe', () => {
	it('connects to a listening port and refuses a closed one', async () => {
		const server: Server = createServer((s) => s.destroy());
		await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
		const port = (server.address() as { port: number }).port;
		try {
			expect(await realProbe(`http://127.0.0.1:${port}`, 800)).toBe(true);
		} finally {
			await new Promise((r) => server.close(r));
		}
		expect(await realProbe(`http://127.0.0.1:${port}`, 800)).toBe(false);
	});
});

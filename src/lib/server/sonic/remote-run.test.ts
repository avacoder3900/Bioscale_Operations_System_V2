import { describe, it, expect, vi, beforeEach } from 'vitest';

// Device stand-in: get_state, run_screen and load_assay answers per test.
const device = { state: 0, runScreen: 1, loadAssay: 0, calls: [] as string[] };
vi.mock('$lib/server/particle', () => ({
	callFunction: async (_id: string, fn: string, arg: string) => {
		device.calls.push(`${fn}(${arg})`);
		if (fn === 'get_state') return { return_value: device.state };
		if (fn === 'run_screen') return { return_value: device.runScreen };
		if (fn === 'load_assay') return { return_value: device.loadAssay };
		throw new Error('not found');
	}
}));
const audits: string[] = [];
vi.mock('$lib/server/db', () => ({
	Spu: {},
	AuditLog: { create: async (d: any) => audits.push(d.action) },
	generateId: () => 'id'
}));
vi.mock('$lib/server/spu-journal', () => ({ appendSpuJournal: async () => ({ ok: true }) }));

const { startSonicRun, requestSonicAssayLoad } = await import('./remote-run');
const spu = { _id: 's1', udi: 'BT-M01-0000-0211', deviceId: 'dev1' };

beforeEach(() => {
	Object.assign(device, { state: 0, runScreen: 1, loadAssay: 0, calls: [] });
	audits.length = 0;
});

describe('startSonicRun', () => {
	it('starts an idle unit with run_screen 2,1,A78C7989', async () => {
		const r = await startSonicRun(spu, 'note');
		expect(r.queued).toBe(true);
		expect(device.calls).toEqual(['get_state()', 'run_screen(2,1,A78C7989)']);
		expect(audits).toEqual(['sonic_remote_run_requested']);
	});

	it('does not start a busy unit, and says to retry', async () => {
		device.state = 6;
		const r = await startSonicRun(spu, null);
		expect(r).toMatchObject({ queued: false, retryable: true });
		expect(device.calls).toEqual(['get_state()']);
	});

	it('a missing assay requests a load and is retryable', async () => {
		device.runScreen = -3;
		const r = await startSonicRun(spu, null);
		expect(r).toMatchObject({ queued: false, retryable: true });
		expect(device.calls).toContain('load_assay(A78C7989)');
		expect(audits).toContain('sonic_assay_load_requested');
	});

	it('a cartridge in the slot is not retried', async () => {
		device.runScreen = -2;
		expect(await startSonicRun(spu, null)).toMatchObject({ queued: false, retryable: false });
	});
});

describe('requestSonicAssayLoad', () => {
	it('loads A78C7989 on an idle unit', async () => {
		expect(await requestSonicAssayLoad(spu)).toMatchObject({ requested: true, assayId: 'A78C7989' });
	});

	it('refuses a busy unit and reports a rejected id', async () => {
		device.state = 6;
		expect(await requestSonicAssayLoad(spu)).toMatchObject({ requested: false });
		device.state = 0;
		device.loadAssay = 8;
		expect(await requestSonicAssayLoad(spu)).toMatchObject({ requested: false, error: 'load_assay returned 8' });
	});

	it('refuses a unit with no Particle device', async () => {
		expect(await requestSonicAssayLoad({ ...spu, deviceId: null })).toMatchObject({ requested: false });
	});
});

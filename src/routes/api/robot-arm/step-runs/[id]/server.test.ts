/** GET /api/robot-arm/step-runs/:id — session auth, 404, 501 passthrough (STEP-PROGRAM-1 §10). */
import { describe, expect, it, vi, beforeEach } from 'vitest';

let impl: (id: string) => Promise<unknown> = async () => null;

vi.mock('$lib/server/db/connection', () => ({ connectDB: async () => {} }));
vi.mock('$lib/server/step-program/service', async () => {
	class StepProgramError extends Error {
		constructor(
			public status: number,
			message: string
		) {
			super(message);
		}
	}
	return { StepProgramError, getStepRun: (id: string) => impl(id) };
});

const { GET } = await import('./+server');
const { StepProgramError } = await import('$lib/server/step-program/service');

const reader = { _id: 'u1', username: 'op', roles: [{ roleId: 'r', roleName: 'Ops', permissions: ['manufacturing:read'] }] };
const call = (user: unknown, id = 'run1') => (GET as any)({ params: { id }, locals: { user } });

describe('GET /api/robot-arm/step-runs/:id', () => {
	beforeEach(() => {
		impl = async () => null;
	});
	it('401 without a session', async () => {
		expect((await call(null)).status).toBe(401);
	});
	it('403 without manufacturing:read', async () => {
		await expect(call({ ...reader, roles: [{ roleId: 'r', roleName: 'X', permissions: [] }] })).rejects.toMatchObject({ status: 403 });
	});
	it('404 when the run does not exist', async () => {
		expect((await call(reader)).status).toBe(404);
	});
	it('returns the run', async () => {
		impl = async (id) => ({ _id: id, status: 'running' });
		const res = await call(reader, 'abc');
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ run: { _id: 'abc', status: 'running' } });
	});
	it('passes a service error status through', async () => {
		impl = async () => {
			throw new StepProgramError(501, 'Not Implemented');
		};
		const res = await call(reader);
		expect(res.status).toBe(501);
		expect(await res.json()).toEqual({ error: 'Not Implemented' });
	});
});

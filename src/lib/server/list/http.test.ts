import { describe, expect, it } from 'vitest';
import { ListError } from './logic';
import { listActor, listBody, listResponse } from './http';

const user = (permissions: string[]) => ({ _id: 'u1', username: 'intern', roles: [{ roleId: 'r', roleName: 'r', permissions }] }) as any;
const body = async (r: Response) => ({ status: r.status, json: await r.json() });

describe('list API plumbing (PRD 04 §7, R37)', () => {
	it('no session → 401 "Sign in first."', async () => {
		expect(await body(listActor({ user: null } as any, 'kanban:read') as Response)).toEqual({ status: 401, json: { error: 'Sign in first.' } });
	});
	it('a reader may read but every write is 403 with the message', async () => {
		const locals = { user: user(['kanban:read']) } as any;
		expect(listActor(locals, 'kanban:read')).toEqual({ _id: 'u1', username: 'intern' });
		expect(await body(listActor(locals, 'kanban:write') as Response)).toEqual({ status: 403, json: { error: 'You do not have access to the list.' } });
	});
	it('a writer gets an actor', () => {
		expect(listActor({ user: user(['kanban:read', 'kanban:write']) } as any, 'kanban:write')).toEqual({ _id: 'u1', username: 'intern' });
	});
	it('maps ListError codes to 404 / 400 and hides anything else behind a 500', async () => {
		expect(await body(await listResponse(async () => { throw new ListError('NOT_FOUND', 'Item not found.'); }))).toEqual({ status: 404, json: { error: 'Item not found.', code: 'NOT_FOUND' } });
		expect((await listResponse(async () => { throw new ListError('TITLE_REQUIRED', 'x'); })).status).toBe(400);
		const quiet = console.error;
		console.error = () => {};
		try {
			expect(await body(await listResponse(async () => { throw new Error('mongo exploded at 10.0.0.5'); }))).toEqual({ status: 500, json: { error: 'Something went wrong. Try again.' } });
		} finally {
			console.error = quiet;
		}
	});
	it('refuses a body over 32 KB with 413 and a non-object with 400', async () => {
		const req = (text: string) => new Request('http://x/', { method: 'POST', body: text });
		expect(((await listBody(req(JSON.stringify({ title: 'é'.repeat(20000) })))) as Response).status).toBe(413);
		expect(((await listBody(req('[1]'))) as Response).status).toBe(400);
		expect(await listBody(req('{"title":"a"}'))).toEqual({ title: 'a' });
	});
});

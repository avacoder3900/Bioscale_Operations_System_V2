import { describe, it, expect } from 'vitest';
import { appFetch, getPageData } from '../helpers/client';

describe('Kanban', () => {
  // PRD 05: the board pages are retired; old URLs redirect to the list.
  it('GET /kanban redirects to /list', async () => {
    const res = await appFetch('/kanban', { redirect: 'manual' });
    expect(res.status).toBe(308);
    expect(res.headers.get('location')).toBe('/list');
  });

  it('retired board URLs redirect per PRD 05 R8', async () => {
    const cases: [string, number, string][] = [
      ['/kanban/people', 308, '/list/team'],
      ['/kanban/inventory', 308, '/list/holding'],
      ['/kanban/capture', 308, '/list/holding'],
      ['/kanban/flow', 302, '/list'],
      ['/kanban/roadmap', 302, '/list'],
      ['/kanban/policy', 302, '/list'],
    ];
    for (const [path, code, target] of cases) {
      const res = await appFetch(path, { redirect: 'manual' });
      expect(res.status, path).toBe(code);
      expect(res.headers.get('location'), path).toBe(target);
    }
  });

  it('GET /list returns my list', async () => {
    const { status } = await getPageData('/list');
    expect(status).toBe(200);
  });

  it('GET /kanban/archived returns archived tasks', async () => {
    const { status, pageKeys } = await getPageData('/kanban/archived');
    expect(status).toBe(200);
  });

  it('POST /api/kanban/move is gone (PRD 05 R12)', async () => {
    const res = await appFetch('/api/kanban/move', { method: 'POST', body: {} });
    expect(res.status).toBe(404);
  });
});

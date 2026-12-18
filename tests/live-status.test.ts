import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  activeSessionMember: vi.fn(),
  listRunningJobs: vi.fn(),
  notifyView: vi.fn(),
}));

vi.mock('../src/db/client', () => ({ db: {} }));
vi.mock('../src/core/read/member', () => ({
  activeSessionMember: mocks.activeSessionMember,
}));
vi.mock('../src/core/read/progress', () => ({
  listRunningJobs: mocks.listRunningJobs,
}));
vi.mock('../src/core/read/notify', () => ({
  notifyView: mocks.notifyView,
}));

import { GET } from '../app/api/live/status/route.js';

describe('GET /api/live/status', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns 401 with no-store when session is missing or invalid', async () => {
    mocks.activeSessionMember.mockResolvedValue(null);
    const res = await GET(new Request('https://flower.dirctable.com/api/live/status?only=jobs'));
    expect(res.status).toBe(401);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(mocks.listRunningJobs).not.toHaveBeenCalled();
    expect(mocks.notifyView).not.toHaveBeenCalled();
  });

  it('queries only jobs when ?only=jobs is set', async () => {
    mocks.activeSessionMember.mockResolvedValue({ id: 'm1', name: 'alice' });
    mocks.listRunningJobs.mockResolvedValue([{ jobId: 'j1', title: 'demo' }]);

    const res = await GET(new Request('https://flower.dirctable.com/api/live/status?only=jobs'));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ jobs: [{ jobId: 'j1', title: 'demo' }] });
    expect(mocks.listRunningJobs).toHaveBeenCalledTimes(1);
    expect(mocks.notifyView).not.toHaveBeenCalled();
  });

  it('queries only notices when ?only=notices is set', async () => {
    const member = { id: 'm1', name: 'alice' };
    mocks.activeSessionMember.mockResolvedValue(member);
    mocks.notifyView.mockResolvedValue({ notices: [], unread: 2 });

    const res = await GET(new Request('https://flower.dirctable.com/api/live/status?only=notices'));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ notices: { notices: [], unread: 2 } });
    expect(mocks.notifyView).toHaveBeenCalledTimes(1);
    expect(mocks.listRunningJobs).not.toHaveBeenCalled();
  });
});

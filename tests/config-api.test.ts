import { beforeEach, expect, it, vi } from 'vitest';
import { authenticate } from '../mcp/tokens.js';
import { handleApiRequest } from '../src/api/router.js';
import { db } from '../src/db/client.js';
import { getConfigChecklist, setConfigMode, verifyConfigItems } from '../src/core/requirements/config-check.js';
import { AppError } from '../src/core/errors.js';

vi.mock('../mcp/tokens.js', async importOriginal => ({
  ...await importOriginal<typeof import('../mcp/tokens.js')>(), authenticate: vi.fn(),
}));
vi.mock('../src/core/requirements/config-check.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/requirements/config-check.js')>(),
  setConfigMode: vi.fn(), getConfigChecklist: vi.fn(), verifyConfigItems: vi.fn(),
}));

const requirementId = '00000000-0000-4000-8000-000000000001';
const identity = { tokenId: 'token', memberId: 'member', member: '甲', scope: 'write' as const };
function request(path: string, body?: unknown) {
  return handleApiRequest(new Request(`http://localhost/api/v1/requirements/${requirementId}/${path}`, {
    method: body === undefined ? 'GET' : 'POST', body: JSON.stringify(body),
  }));
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(authenticate).mockResolvedValue({ ok: true, identity });
});

it('读取总表时仅 refresh=1 强制刷新', async () => {
  for (const [query, refresh] of [['', false], ['?refresh=1', true]] as const) {
    expect((await request('config-items' + query)).status).toBe(200);
    expect(getConfigChecklist).toHaveBeenLastCalledWith(db, '甲', { requirementId, refresh });
  }
});

it('模式切换与逐项确认使用路径里的需求和令牌身份', async () => {
  vi.mocked(setConfigMode).mockResolvedValue({ configCheck: 'pending' });
  const response = await request('config-mode', { requirementId: 'other', mode: 'pending' });
  expect(await response.json()).toEqual({ configCheck: 'pending' });
  expect(setConfigMode).toHaveBeenCalledWith(db, '甲', { requirementId, mode: 'pending' });
  vi.mocked(verifyConfigItems).mockRejectedValue(new AppError('forbidden', '没有编辑权限'));
  expect((await request('config-verify', { recordIds: ['a'] })).status).toBe(403);
  expect(verifyConfigItems).toHaveBeenCalledWith(db, '甲', { requirementId, recordIds: ['a'] });
});

it('只读令牌不能切换模式或确认配置', async () => {
  vi.mocked(authenticate).mockResolvedValue({ ok: true, identity: { ...identity, scope: 'read' } });
  for (const path of ['config-mode', 'config-verify']) {
    expect((await (await request(path, {})).json()).error).toBe('forbidden');
  }
  expect(setConfigMode).not.toHaveBeenCalled();
  expect(verifyConfigItems).not.toHaveBeenCalled();
});

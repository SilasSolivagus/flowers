import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { ALLOWED_CATALOG_FILES, readCatalogConfig, readOverview, resolveTruthDir } from '../mcp/truth-store.js';
import { TRUTH_TOOLS } from '../mcp/truth-tools.js';

const identity = { tokenId: 'fixture', memberId: 'fixture', member: '测试', scope: 'read' } as const;
let temp: string;
let root: string;
async function call(name: string, args: unknown = {}) {
  const result = await TRUTH_TOOLS.find(t => t.name === 'truth_' + name)!.call(identity, args);
  expect(result).toHaveLength(1);
  return result[0]!;
}
beforeAll(async () => {
  temp = await fs.mkdtemp(path.join(tmpdir(), 'flowers-truth-'));
  root = path.join(temp, 'truth');
  vi.stubEnv('PRODUCT_TRUTH_DIR', root);
  const fixtures: Record<string, string> = {
    'INDEX.md': '# 模块\n| share.share-link | 分享 |\n| vip.member | 会员 |',
    'tech-map/INDEX.md': '# 技术地图',
    'domains/share/share-link/prd.md': '# 分享\n## F-02 Links\nBefore\nRed BLUE\nAfter\n### Nested\nRed only\n## F-03\nEnd',
    'domains/share/share-link/manifest.json': '{"owner":"PM"}',
    'domains/vip/member/changelog.md': Array.from({ length: 310 }, (_, i) => 'changed ' + i).join('\n'),
    'tech-map/modules/share.share-link.md': '# Storage\nblue only',
    'tech-map/table-access-matrix.md': 'massive ' + 'x'.repeat(18000),
    'tech-map/redis-lock-matrix.md': '# Locks',
    'catalog/dynamic-config-values.json': '{"Quota":{"value":1},"Unused":2}',
    'catalog/tidb-live-config-snapshot.json': '{"api_server_base_config":{"Quota":{"value":2},"Private":3}}',
    'catalog/dual-stack-resolutions.json': '{}',
    'catalog/domain-tree.json': '{}',
    'catalog/repo-roles.json': '"excluded"',
    'index.html': 'excluded',
    'tech-map/raw/private.md': 'excluded',
    'handbook/guide.md': 'excluded',
    'releases/INDEX.md': 'excluded',
  };
  for (const [name, body] of Object.entries(fixtures)) {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, body);
  }
  await fs.writeFile(path.join(temp, 'secret.md'), 'external');
  await fs.symlink(path.join(temp, 'secret.md'), path.join(root, 'tech-map/modules/external.md'));
  await fs.symlink(path.join(root, 'catalog/repo-roles.json'), path.join(root, 'tech-map/modules/alias.md'));
});
afterAll(async () => {
  vi.unstubAllEnvs();
  if (temp) await fs.rm(temp, { recursive: true, force: true });
});

it('exposes exactly five read-only tools', () => {
  expect(TRUTH_TOOLS.map(t => t.name)).toEqual(['truth_overview', 'truth_search', 'truth_read_module', 'truth_read_tech_map', 'truth_read_config']);
  for (const t of TRUTH_TOOLS) {
    expect(t.scope).toBe('read');
    expect(t.action).toBeNull();
    expect(t.description.endsWith('权限：只读。本工具直接返回数据（纯读）。')).toBe(true);
  }
});

it('reads both indexes and filters module rows case-insensitively', async () => {
  const full = await call('overview');
  expect(full).toContain('vip.member');
  expect(full).toContain('# 技术地图');
  const filtered = await call('overview', { domain: 'ShArE' });
  expect(filtered).toContain('share.share-link');
  expect(filtered).not.toContain('vip.member');
  expect(await call('overview', { domain: 'other' })).toContain('未匹配');
  await expect(readOverview({ truthDir: path.join(temp, 'missing') })).rejects.toMatchObject({ code: 'truth_unavailable' });
  await expect(resolveTruthDir(path.join(temp, 'secret.md'))).rejects.toMatchObject({ code: 'truth_unavailable' });
});

it('searches words on the same line and retains heading, line number and adjacent lines', async () => {
  const query = ' BLUE   rEd ';
  expect(await call('search', { query })).toBe('domains/share/share-link/prd.md:L4 · F-02 Links\nBefore\nRed BLUE\nAfter');
  const any = await call('search', { query, match: 'any' });
  expect(any).toContain('prd.md:L7 · Nested');
  expect(any).toContain('tech-map/modules/share.share-link.md:L2 · Storage');
  expect(await call('search', { query: 'excluded' })).toContain('未找到');
  expect(await call('search', { query: 'blue', scope: 'tech-map', moduleId: 'share.share-link' })).not.toContain('prd.md');
});

it('caps search hits and output length', async () => {
  for (const [maxHits, count] of [[undefined, 15], [0, 1], [100, 30]] as const) {
    const result = await call('search', { query: 'changed', maxHits });
    expect(result.match(/changelog\.md:L/g)).toHaveLength(count);
  }
  const result = await call('search', { query: 'massive' });
  expect(result.length).toBeLessThanOrEqual(16000);
  expect(result).toContain('截断');
});

it('reads module outlines, nested sections, manifest keys and paginated slices', async () => {
  const moduleId = 'share.share-link';
  expect(await call('read_module', { moduleId, mode: 'outline' })).toContain('[L2-L7] ## F-02 Links');
  const section = await call('read_module', { moduleId, section: 'f-02' });
  expect(section).toContain('### Nested\nRed only');
  expect(section).not.toContain('F-03');
  expect(await call('read_module', { moduleId, startLine: 3, endLine: 4 })).toContain('共 9 行） [L3-L4]\nBefore\nRed BLUE');
  expect(await call('read_module', { moduleId, file: 'manifest', mode: 'outline' })).toContain('owner');
  expect(await call('read_module', { moduleId: 'vip.member', file: 'changelog', endLine: 310 })).toContain('[L1-L250]');
});

it('rejects invalid tool inputs including module traversal and root overrides', async () => {
  for (const moduleId of ['share', '../share', 'share.../prd', 'share.a/b', 'share.a\0']) {
    await expect(call('read_module', { moduleId })).rejects.toMatchObject({ code: 'invalid_input' });
  }
  await expect(call('overview', { truthDir: temp })).rejects.toMatchObject({ code: 'invalid_input' });
});

it('lists and reads only published tech map files', async () => {
  const index = await call('read_tech_map');
  expect(index).toContain('# 技术地图');
  expect(index).toContain('modules/share.share-link.md');
  expect(index).toContain('redis-lock-matrix.md');
  expect(index).not.toContain('raw');
  expect(await call('read_tech_map', { target: 'modules/share.share-link.md' })).toContain('blue only');
  for (const target of ['raw/private.md', 'modules/../INDEX.md', '/INDEX.md', 'modules/external.md', 'modules/alias.md']) {
    await expect(call('read_tech_map', { target })).rejects.toMatchObject({ code: 'forbidden_truth_file' });
  }
});

it('lists catalog sizes, summarizes entries and finds flat and nested keys', async () => {
  const listing = await call('read_config');
  for (const name of ALLOWED_CATALOG_FILES) expect(listing).toContain(name);
  expect(listing).toContain('2 字节');
  expect(listing).not.toContain('repo-roles');
  const file = 'dynamic-config-values.json';
  expect(await call('read_config', { file, limit: 1 })).toContain('共 2 项');
  expect(await call('read_config', { file, query: 'quota' })).toBe('Quota: {"value":1}');
  expect(await call('read_config', { file: 'tidb-live-config-snapshot.json', query: 'QUOTA' }))
    .toBe('api_server_base_config.Quota: {"value":2}');
});

it('rejects non-allowlisted config names at the store boundary', async () => {
  for (const file of ['repo-roles.json', '../secret.json', 'token-prod.json', 'obligation-ledger.json', 'dead-code-list.json']) {
    await expect(readCatalogConfig({ file: file as typeof ALLOWED_CATALOG_FILES[number] }))
      .rejects.toMatchObject({ code: 'forbidden_truth_file' });
  }
});

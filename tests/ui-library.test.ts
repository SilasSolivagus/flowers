import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import * as assetsRoute from '../app/ui-library/assets/[...path]/route.js';
import {
  applyPendingBatch, ignorePendingBatch, listPendingBatches, readLibraryView,
  resolveUiLibraryAsset, resolveUiPendingRoot,
} from '../mcp/ui-library.js';

let baselineRoot: string;
let pendingRoot: string;
const createdBatches: string[] = [];

const OLD_PNG = Buffer.from('old-png');
const NEW_PNG = Buffer.from('new-png');

async function put(root: string, file: string, content: string | Buffer): Promise<void> {
  await mkdir(dirname(join(root, file)), { recursive: true });
  await writeFile(join(root, file), content);
}

/** 造一个待确认批次；summary 里故意写外部绝对路径，验证只按 basename 回到批次目录。 */
async function makeBatch(batchId: string, opts: { candidate?: boolean; figma?: boolean } = {}): Promise<string> {
  createdBatches.push(batchId);
  const dir = join(pendingRoot, batchId);
  await rm(dir, { recursive: true, force: true });
  await put(dir, 'before/p1-demo-context.png', OLD_PNG);
  await put(dir, 'after/p1-demo-context.png', NEW_PNG);
  await put(dir, 'diff/p1-demo-context-diff.png', Buffer.from('diff-png'));
  if (opts.candidate) await put(dir, 'candidates/p1-demo-context.html', '<!doctype html><p>new</p>');
  if (opts.figma) await put(dir, 'incremental-diff-figma-bundle.json', '{"version":1}');
  await put(dir, 'diff-summary.json', JSON.stringify({
    baseCommits: { 'frontend.git': 'aaaaaaaa11112222' },
    headCommits: { 'frontend.git': 'bbbbbbbb33334444' },
    changedFilesByRepo: { 'frontend.git': ['src/a.vue', 'src/b.vue'] },
    boards: [{
      sceneId: 'p1-demo',
      kind: 'context',
      name: '演示场景 · 整屏',
      libraryPng: '/etc/should-not-be-used.png',
      before: '/srv/elsewhere/before/p1-demo-context.png',
      after: '/srv/elsewhere/after/p1-demo-context.png',
      diff: '/srv/elsewhere/diff/p1-demo-context-diff.png',
      changed_pixels: 1234,
      diff_ratio_pct: 0.5,
    }, {
      sceneId: 'ghost',
      kind: 'context',
      name: '缺文件',
      before: '../../../etc/passwd',
      after: null,
      diff: null,
    }],
  }));
  return dir;
}

beforeAll(async () => {
  baselineRoot = await mkdtemp(join(tmpdir(), 'flowers-ui-library-'));
  vi.stubEnv('UI_BASELINE_DIR', baselineRoot);
  await put(baselineRoot, 'library/catalog_index.json', JSON.stringify({
    scenes: [
      {
        id: 'p1-demo', label: '演示场景', end: 'desktop', page_name: '演示页',
        viewport: { width: 1440, height: 900 }, is_modal: false,
        context_html: 'library/desktop/html/contexts/p1-demo-context.html',
        context_png_2x: 'library/desktop/screenshots/contexts/p1-demo-context.png',
        components: [{ id: 'btn.demo', name: '演示按钮' }, { id: '', name: '' }],
      },
      {
        id: 'p1-evil', label: '越界', end: 'tv',
        context_png_2x: 'library/../../outside.png',
        context_html: '/etc/passwd',
      },
    ],
    prompt_templates: [{
      template_id: 'TPL-DESK-L1-OK', name: '桌面一级成功轻提示', end_group: 'DESK', tier: 'L1',
      sample_body: '文件已保存', sample_buttons: [{ label: '知道了' }],
    }],
  }));
  await put(baselineRoot, 'library/desktop/screenshots/contexts/p1-demo-context.png', OLD_PNG);
  await put(baselineRoot, 'library/desktop/html/contexts/p1-demo-context.html', '<!doctype html><p>old</p>');
  await put(baselineRoot, 'library/secret.json', '{}');
  pendingRoot = resolveUiPendingRoot();
});

beforeEach(async () => {
  await writeFile(join(baselineRoot, 'library/desktop/screenshots/contexts/p1-demo-context.png'), OLD_PNG);
  await writeFile(join(baselineRoot, 'library/desktop/html/contexts/p1-demo-context.html'), '<!doctype html><p>old</p>');
});

afterAll(async () => {
  vi.unstubAllEnvs();
  for (const id of createdBatches) await rm(join(pendingRoot, id), { recursive: true, force: true });
  await rm(baselineRoot, { recursive: true, force: true });
});

describe('readLibraryView', () => {
  it('maps scenes, drops paths outside library and counts ends', () => {
    const view = readLibraryView();
    const demo = view.scenes.find((scene) => scene.id === 'p1-demo');
    expect(demo).toMatchObject({
      label: '演示场景', end: 'desktop', width: 1440, height: 900,
      contextPng: 'library/desktop/screenshots/contexts/p1-demo-context.png',
      components: ['演示按钮'],
    });
    const evil = view.scenes.find((scene) => scene.id === 'p1-evil');
    expect(evil?.contextPng).toBeNull();
    expect(evil?.contextHtml).toBeNull();
    expect(view.ends.find((end) => end.id === 'desktop')?.count).toBe(1);
    expect(view.ends).toHaveLength(7);
    expect(view.templates[0]).toMatchObject({ id: 'TPL-DESK-L1-OK', endGroupLabel: '桌面', buttons: ['知道了'] });
  });
});

describe('pending batches', () => {
  it('lists a batch using only files inside the batch folder', async () => {
    await makeBatch('test-batch-list', { figma: true });
    const batch = listPendingBatches().find((item) => item.id === 'test-batch-list');
    expect(batch).toBeDefined();
    expect(batch?.state).toBe('pending');
    expect(batch?.figmaBundle).toBe('incremental-diff-figma-bundle.json');
    expect(batch?.repos).toEqual([{ name: 'frontend.git', base: 'aaaaaaaa', head: 'bbbbbbbb', files: 2 }]);
    expect(batch?.boards[0]).toMatchObject({
      sceneId: 'p1-demo', before: 'before/p1-demo-context.png', after: 'after/p1-demo-context.png',
      diff: 'diff/p1-demo-context-diff.png', changedPixels: 1234, candidateHtml: null,
    });
    expect(batch?.boards[1]).toMatchObject({ sceneId: 'ghost', before: null, after: null, diff: null });
  });

  it('applies candidate png and html onto catalog paths, then refuses a second decision', async () => {
    await makeBatch('test-batch-apply', { candidate: true });
    expect(applyPendingBatch('test-batch-apply', '吕品')).toEqual({ applied: 2 });
    expect(await readFile(join(baselineRoot, 'library/desktop/screenshots/contexts/p1-demo-context.png'))).toEqual(NEW_PNG);
    expect(await readFile(join(baselineRoot, 'library/desktop/html/contexts/p1-demo-context.html'), 'utf8'))
      .toContain('new');
    expect(existsSync('/etc/should-not-be-used.png')).toBe(false);
    const status = JSON.parse(await readFile(join(pendingRoot, 'test-batch-apply', 'status.json'), 'utf8'));
    expect(status).toMatchObject({ state: 'applied', by: '吕品', files: 2 });
    expect(listPendingBatches().find((item) => item.id === 'test-batch-apply')?.state).toBe('applied');
    expect(() => applyPendingBatch('test-batch-apply', '吕品')).toThrow('已经处理过');
    expect(() => ignorePendingBatch('test-batch-apply', '吕品')).toThrow('已经处理过');
  });

  it('ignores a batch without touching the library', async () => {
    await makeBatch('test-batch-ignore');
    ignorePendingBatch('test-batch-ignore', '吕品');
    expect(await readFile(join(baselineRoot, 'library/desktop/screenshots/contexts/p1-demo-context.png'))).toEqual(OLD_PNG);
    expect(listPendingBatches().find((item) => item.id === 'test-batch-ignore')).toMatchObject({
      state: 'ignored', decidedBy: '吕品',
    });
  });

  it('rejects bad and unknown batch ids', () => {
    expect(() => applyPendingBatch('../x', '吕品')).toThrow('批次编号不合法');
    expect(() => ignorePendingBatch('no-such-batch', '吕品')).toThrow('这个批次不存在');
  });
});

describe('assets', () => {
  it('whitelists library and pending files only', async () => {
    await makeBatch('test-batch-assets', { candidate: true, figma: true });
    expect(resolveUiLibraryAsset(['library', 'desktop', 'screenshots', 'contexts', 'p1-demo-context.png'])?.type).toBe('png');
    expect(resolveUiLibraryAsset(['library', 'desktop', 'html', 'contexts', 'p1-demo-context.html'])?.type).toBe('html');
    expect(resolveUiLibraryAsset(['library', 'secret.json'])).toBeNull();
    expect(resolveUiLibraryAsset(['library', 'catalog_index.json'])).toBeNull();
    expect(resolveUiLibraryAsset(['library', '..', 'library', 'catalog_index.json'])).toBeNull();
    expect(resolveUiLibraryAsset(['library', '%2e%2e', 'x.png'])).toBeNull();
    expect(resolveUiLibraryAsset(['library', '..%252F..%252Fx.png'])).toBeNull();
    expect(resolveUiLibraryAsset(['pending', 'test-batch-assets', 'after', 'p1-demo-context.png'])?.type).toBe('png');
    expect(resolveUiLibraryAsset(['pending', 'test-batch-assets', 'candidates', 'p1-demo-context.html'])?.type).toBe('html');
    expect(resolveUiLibraryAsset(['pending', 'test-batch-assets', 'incremental-diff-figma-bundle.json'])?.type).toBe('figma');
    expect(resolveUiLibraryAsset(['pending', 'test-batch-assets', 'diff-summary.json'])).toBeNull();
    expect(resolveUiLibraryAsset(['pending', 'test-batch-assets', 'status.json'])).toBeNull();
    expect(resolveUiLibraryAsset(['pending', 'test-batch-assets', 'after', 'missing.png'])).toBeNull();
    expect(resolveUiLibraryAsset(['other', 'x.png'])).toBeNull();
  });

  it('serves html sandboxed, figma as attachment and 404 for the summary', async () => {
    await makeBatch('test-batch-route', { candidate: true, figma: true });
    const get = (path: string[]) => assetsRoute.GET(new Request('http://x/'), { params: Promise.resolve({ path }) });

    const html = await get(['library', 'desktop', 'html', 'contexts', 'p1-demo-context.html']);
    expect(html.status).toBe(200);
    expect(html.headers.get('content-security-policy')).toContain('sandbox allow-scripts');
    expect(html.headers.get('content-security-policy')).not.toContain('allow-same-origin');

    const png = await get(['pending', 'test-batch-route', 'diff', 'p1-demo-context-diff.png']);
    expect(png.headers.get('content-type')).toBe('image/png');
    expect(png.headers.get('x-content-type-options')).toBe('nosniff');

    const figma = await get(['pending', 'test-batch-route', 'incremental-diff-figma-bundle.json']);
    expect(figma.headers.get('content-disposition')).toBe(
      'attachment; filename="test-batch-route-incremental-diff-figma-bundle.json"',
    );

    expect((await get(['pending', 'test-batch-route', 'diff-summary.json'])).status).toBe(404);
  });
});

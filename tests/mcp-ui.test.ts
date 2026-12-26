import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import * as all from '../app/mcp/route.js';
import * as uiRoute from '../app/mcp/ui/route.js';
import * as previewRoute from '../app/ui-preview/[draftId]/[...asset]/route.js';
import { mintToken, revokeToken } from '../mcp/tokens.js';
import { resolveUiPreviewRoot } from '../mcp/ui-store.js';
import { db, pool } from '../src/db/client.js';
import { idOf, resetDb, seedPeople } from './helpers/db.js';

const uiNames = [
  'ui_search_baseline', 'ui_compose_screen', 'ui_compose_flow', 'ui_attach_requirement',
];
type McpPath = '/mcp' | '/mcp/ui';
const tokens = { read: '', write: '', other: '' };
let revoked: string;
let baselineRoot: string;
let http: Server;
let base: string;

const AUTHOR_STUB = `import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const val = (flag) => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};
const scene = val('--scene');
const out = val('--out-dir');
const name = val('--name');
if (!scene || !out || !name) {
  console.error('Error: Missing required args');
  process.exit(1);
}
if (scene === 'missing-scene') {
  console.error('Error: Unknown scene: ' + scene + '\\n    at compose (/tmp/stub.mjs:1:1)');
  process.exit(1);
}
fs.mkdirSync(out, { recursive: true });
const noShot = args.includes('--no-shot');
const figma = args.includes('--export-figma-json');
fs.writeFileSync(path.join(out, name + '.html'),
  '<!doctype html><html><head><meta charset="utf-8"><title>' + name + '</title></head><body><div data-screen="' + name + '">' + scene + '</div><script>window.__ui = 1</script></body></html>');
fs.writeFileSync(path.join(out, name + '-card.html'),
  '<!doctype html><html><body><div data-card="' + name + '">card</div></body></html>');
if (!noShot) {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  fs.writeFileSync(path.join(out, name + '@2x.png'), png);
  fs.writeFileSync(path.join(out, name + '-card@2x.png'), png);
}
let figmaPath = null;
if (figma) {
  figmaPath = path.join(out, name + '.figma-bundle.json');
  fs.writeFileSync(figmaPath, JSON.stringify({ version: 1, stage: 2 }));
}
const delivery = {
  base_scene_id: scene,
  source_repo: 'test',
  injected_templates: ['TPL-DESK-L1-OK'],
  viewport: { width: 1440, height: 900 },
  html_path: path.join(out, name + '.html'),
  card_html_path: path.join(out, name + '-card.html'),
  png_2x_path: noShot ? null : path.join(out, name + '@2x.png'),
  card_png_2x_path: noShot ? null : path.join(out, name + '-card@2x.png'),
  figma_bundle_path: figmaPath,
  interactive_targets: [{ id: 'btn.demo', name: '演示按钮' }],
};
fs.writeFileSync(path.join(out, name + '.delivery.json'), JSON.stringify(delivery, null, 2));
console.log(JSON.stringify(delivery));
`;

const FLOW_STUB = `import fs from 'node:fs';
const args = process.argv.slice(2);
const val = (flag) => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};
const specPath = val('--spec');
const out = val('--out');
if (!specPath || !out) {
  console.error('Error: Missing --spec or --out');
  process.exit(1);
}
const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
const sections = spec.screens
  .map((screen) => '<section data-screen="' + screen.id + '">' + screen.label + '</section>')
  .join('');
fs.writeFileSync(out,
  '<!doctype html><html><head><meta charset="utf-8"><title>' + spec.title
  + '</title></head><body><h1>' + spec.title + '</h1>' + sections
  + '<p data-transitions="' + spec.transitions.length + '"></p>'
  + '<script>window.__flow = 1</script></body></html>');
`;

beforeAll(async () => {
  baselineRoot = await mkdtemp(join(tmpdir(), 'flowers-ui-baseline-'));
  vi.stubEnv('UI_BASELINE_DIR', baselineRoot);
  vi.stubEnv('FLOWERS_PUBLIC_ORIGIN', '');

  const files: Record<string, string> = {
    'library/catalog_index.json': JSON.stringify({
      scenes: [{
        id: 'p1-demo',
        label: '演示场景',
        end: 'desktop',
        route: '/demo',
        page_name: '演示页',
        is_modal: false,
        viewport: { width: 1440, height: 900 },
        slots: ['main'],
        components: [{ id: 'btn.demo', name: '演示按钮' }],
      }],
      prompt_templates: [{
        template_id: 'TPL-DESK-L1-OK',
        name: '桌面一级成功轻提示',
        tier: 'L1',
        end_group: 'DESK',
        sample_body: '文件已保存',
      }],
    }),
    'library/desktop/html/contexts/p1-demo-context.html':
      '<!doctype html><html><body><div data-baseline-frame="context">demo</div></body></html>',
    'scripts/author_from_baseline.mjs': AUTHOR_STUB,
    'scripts/compose_flow.mjs': FLOW_STUB,
  };
  for (const [file, content] of Object.entries(files)) {
    await mkdir(dirname(join(baselineRoot, file)), { recursive: true });
    await writeFile(join(baselineRoot, file), content);
  }

  await resetDb();
  const people = await seedPeople();
  const memberId = idOf(people, '吕品');
  for (const scopes of ['read', 'write'] as const) {
    tokens[scopes] = (await mintToken(db, { memberId, label: scopes, scopes })).raw;
  }
  const doomed = await mintToken(db, { memberId, label: 'revoked', scopes: 'read' });
  await revokeToken(db, doomed.id);
  revoked = doomed.raw;
  tokens.other = (await mintToken(db, { memberId: idOf(people, '李嘉'), label: 'other', scopes: 'write' })).raw;

  http = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', base);
    try {
      if (url.pathname.startsWith('/ui-preview/')) {
        if (req.method !== 'GET') {
          res.writeHead(405).end();
          return;
        }
        const parts = url.pathname.split('/').filter((part) => part !== '');
        const draftId = parts[1] ?? '';
        const asset = parts.slice(2);
        const response = await previewRoute.GET(new Request(url), {
          params: Promise.resolve({ draftId, asset }),
        });
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(Buffer.from(await response.arrayBuffer()));
        return;
      }
      const route = url.pathname === '/mcp'
        ? all
        : url.pathname === '/mcp/ui'
          ? uiRoute
          : undefined;
      if (!route || (req.method !== 'GET' && req.method !== 'POST')) {
        res.writeHead(route ? 405 : 404).end();
        return;
      }
      const headers = new Headers();
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        headers.append(req.rawHeaders[i]!, req.rawHeaders[i + 1]!);
      }
      const response = await route[req.method](new Request(url, {
        method: req.method,
        headers,
        body: req.method === 'POST' ? new Uint8Array(await buffer(req)) : undefined,
      }));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      res.destroy(error as Error);
    }
  });
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject).listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});

afterAll(async () => {
  vi.unstubAllEnvs();
  if (http?.listening) await new Promise<void>((resolve) => http.close(() => resolve()));
  if (baselineRoot) await rm(baselineRoot, { recursive: true, force: true });
  await pool.end();
});

async function connect(path: McpPath, token: string) {
  const client = new Client({ name: 'ui-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(path, base), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  }));
  return client;
}

function textOf(result: unknown): string {
  const blocks = ((result as { content?: Array<{ text?: string }> }).content ?? []);
  return blocks.map((block) => block.text ?? '').join('\n');
}

it('keeps UI tools off /mcp and registers only four tools on /mcp/ui', async () => {
  const allClient = await connect('/mcp', tokens.write);
  try {
    const { tools } = await allClient.listTools();
    const names = tools.map((tool) => tool.name);
    expect(names.some((name) => name.startsWith('ui_'))).toBe(false);
    expect(names).toEqual(expect.arrayContaining(['requirement_list']));
  } finally {
    await allClient.close();
  }

  const uiClient = await connect('/mcp/ui', tokens.write);
  try {
    expect(uiClient.getServerVersion()).toEqual({ name: 'flowers-ui', version: '2.0.0' });
    const { tools } = await uiClient.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([...uiNames].sort());
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBe(tool.name === 'ui_search_baseline');
    }
  } finally {
    await uiClient.close();
  }
});

it('requires a valid Bearer token and rejects GET on /mcp/ui', async () => {
  for (const token of [undefined, revoked]) {
    const response = await fetch(new URL('/mcp/ui', base), {
      method: 'POST', headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
  }
  const response = await fetch(new URL('/mcp/ui', base), {
    headers: { authorization: `Bearer ${tokens.read}` },
  });
  expect(response.status).toBe(405);
  expect(response.headers.get('allow')).toBe('POST');
});

it('allows read tokens to search baseline but blocks compose', async () => {
  const client = await connect('/mcp/ui', tokens.read);
  try {
    const result = await client.callTool({
      name: 'ui_search_baseline',
      arguments: { query: '演示', end: 'desktop' },
    });
    expect(result.isError).toBeFalsy();
    const data = JSON.parse(textOf(result)) as {
      scenes: Array<{ id: string; gallery_url: string; slots: string[] }>;
      prompt_templates: Array<{ template_id: string }>;
    };
    expect(data.scenes[0]?.id).toBe('p1-demo');
    expect(data.scenes[0]?.gallery_url).toBe(`${base}/ui-library?scene=p1-demo`);
    expect(data.scenes[0]?.slots).toEqual(['main']);
    expect(data.prompt_templates).toEqual([]);

    const byBody = await client.callTool({
      name: 'ui_search_baseline',
      arguments: { query: '保存', end: 'desktop' },
    });
    expect(byBody.isError).toBeFalsy();
    const bodyData = JSON.parse(textOf(byBody)) as {
      scenes: unknown[];
      prompt_templates: Array<{ template_id: string; end_group: string }>;
    };
    expect(bodyData.scenes).toEqual([]);
    expect(bodyData.prompt_templates[0]?.template_id).toBe('TPL-DESK-L1-OK');
    expect(bodyData.prompt_templates[0]?.end_group).toBe('DESK');

    const wrongEnd = await client.callTool({
      name: 'ui_search_baseline',
      arguments: { query: '保存', end: 'tv' },
    });
    expect(JSON.parse(textOf(wrongEnd)).prompt_templates).toEqual([]);

    const denied = await client.callTool({
      name: 'ui_compose_screen',
      arguments: { sceneId: 'p1-demo', screenId: 'home' },
    });
    expect(denied.isError).toBe(true);
    expect(textOf(denied)).toContain('权限');
  } finally {
    await client.close();
  }
});

it('runs the full write loop from compose to flow, preview and requirement attach', async () => {
  const client = await connect('/mcp/ui', tokens.write);
  try {
    const search = await client.callTool({ name: 'ui_search_baseline', arguments: {} });
    expect(search.isError).toBeFalsy();
    expect(JSON.parse(textOf(search)).scenes[0].id).toBe('p1-demo');

    const first = await client.callTool({
      name: 'ui_compose_screen',
      arguments: { sceneId: 'p1-demo', screenId: 'home', label: '首页', exportFigma: true },
    });
    expect(first.isError).toBeFalsy();
    const firstData = JSON.parse(textOf(first)) as {
      draftId: string;
      screenId: string;
      htmlUrl: string;
      png2xUrl: string;
      cardPng2xUrl?: string;
      figmaBundleUrl?: string;
      viewport: { width: number; height: number };
      injectedTemplates: string[];
      interactiveTargets: unknown[];
    };
    const draftId = firstData.draftId;
    expect(draftId).toMatch(/^ui-\d{8}-[0-9a-f]{6}$/);
    expect(firstData.screenId).toBe('home');
    expect(firstData.htmlUrl).toBe(`${base}/ui-preview/${draftId}/home.html`);
    expect(firstData.png2xUrl).toBe(`${base}/ui-preview/${draftId}/home@2x.png`);
    expect(firstData.cardPng2xUrl).toBe(`${base}/ui-preview/${draftId}/home-card@2x.png`);
    expect(firstData.figmaBundleUrl).toBe(`${base}/ui-preview/${draftId}/home.figma-bundle.json`);
    expect(firstData.viewport).toEqual({ width: 1440, height: 900 });
    expect(firstData.injectedTemplates).toEqual(['TPL-DESK-L1-OK']);
    expect(firstData.interactiveTargets).toHaveLength(1);

    const second = await client.callTool({
      name: 'ui_compose_screen',
      arguments: { draftId, sceneId: 'p1-demo', screenId: 'detail', label: '详情' },
    });
    expect(second.isError).toBeFalsy();
    const secondData = JSON.parse(textOf(second)) as { draftId: string; htmlUrl: string };
    expect(secondData.draftId).toBe(draftId);
    expect(secondData.htmlUrl).toBe(`${base}/ui-preview/${draftId}/detail.html`);

    const flow = await client.callTool({
      name: 'ui_compose_flow',
      arguments: {
        draftId,
        title: '测试流程',
        initialScreenId: 'home',
        screens: [{ id: 'home', label: '首页' }, { id: 'detail', label: '详情' }],
        transitions: [
          { from: 'home', to: 'detail', action: 'goto', selector: '.btn', compId: 'btn.demo', text: '打开' },
          { from: 'detail', action: 'back', text: '返回' },
        ],
      },
    });
    expect(flow.isError).toBeFalsy();
    const flowData = JSON.parse(textOf(flow)) as {
      draftId: string;
      title: string;
      flowUrl: string;
      screenCount: number;
      transitionCount: number;
      screens: string[];
    };
    expect(flowData).toMatchObject({
      draftId,
      title: '测试流程',
      flowUrl: `${base}/ui-preview/${draftId}/flow.html`,
      screenCount: 2,
      transitionCount: 2,
      screens: ['home', 'detail'],
    });

    const flowResponse = await fetch(`${base}/ui-preview/${draftId}/flow.html`);
    expect(flowResponse.status).toBe(200);
    expect(flowResponse.headers.get('content-security-policy'))
      .toBe("sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:");
    expect(flowResponse.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(await flowResponse.text()).toContain('测试流程');

    const pngResponse = await fetch(`${base}/ui-preview/${draftId}/home@2x.png`);
    expect(pngResponse.status).toBe(200);
    expect(pngResponse.headers.get('content-type')).toBe('image/png');

    const traversal = await fetch(`${base}/ui-preview/${draftId}/..%2F..%2Fpackage.json`);
    expect(traversal.status).toBe(404);
    expect(await traversal.text()).toBe('产物不存在');
    for (const internal of ['meta.json', 'flow-spec.json', 'home.delivery.json']) {
      expect((await fetch(`${base}/ui-preview/${draftId}/${internal}`)).status).toBe(404);
    }
    const bundle = await fetch(`${base}/ui-preview/${draftId}/home.figma-bundle.json`);
    expect(bundle.status).toBe(200);
    expect(bundle.headers.get('content-disposition')).toContain('attachment');

    const badGoto = await client.callTool({
      name: 'ui_compose_flow',
      arguments: { draftId, initialScreenId: 'home', screens: ['home'], transitions: [{ from: 'home', action: 'goto', text: 'x' }] },
    });
    expect(badGoto.isError).toBe(true);

    const intruder = await connect('/mcp/ui', tokens.other);
    try {
      const hijack = await intruder.callTool({
        name: 'ui_compose_screen',
        arguments: { draftId, sceneId: 'p1-demo', screenId: 'home' },
      });
      expect(hijack.isError).toBe(true);
      expect(textOf(hijack)).toContain('请换一个 draftId');
    } finally {
      await intruder.close();
    }

    const seeded = await db.execute<{ id: string }>(sql`
      insert into requirements (number, title, state, requester)
      values (1, 'UI 草稿需求', 'inbox', '吕品')
      returning id`);
    const requirementId = seeded.rows[0]!.id;

    const attached = await client.callTool({
      name: 'ui_attach_requirement',
      arguments: { draftId, requirement: 'PAN-1' },
    });
    expect(attached.isError).toBeFalsy();
    expect(JSON.parse(textOf(attached))).toEqual({
      draftId,
      requirementId,
      number: 'PAN-1',
      stage: 'review',
      artifactUrl: `${base}/uemaster/PAN-1/review-v001.html`,
      previewUrl: `${base}/ui-preview/${draftId}/flow.html`,
    });

    const meta = JSON.parse(
      await readFile(join(resolveUiPreviewRoot(), draftId, 'meta.json'), 'utf8'),
    ) as { pinned: boolean; createdBy: string; screens: Record<string, unknown> };
    expect(meta.pinned).toBe(true);
    expect(meta.createdBy).toBe('吕品');
    expect(Object.keys(meta.screens).sort()).toEqual(['detail', 'home']);
  } finally {
    await client.close();
  }
});

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import * as all from '../app/mcp/route.js';
import * as truth from '../app/mcp/truth/route.js';
import { mintToken, revokeToken } from '../mcp/tokens.js';
import { db, pool } from '../src/db/client.js';
import { idOf, resetDb, seedPeople } from './helpers/db.js';

const truthNames = [
  'truth_overview', 'truth_search', 'truth_read_module', 'truth_read_tech_map', 'truth_read_config',
];
type McpPath = '/mcp' | '/mcp/truth';
const tokens = { read: '', write: '' };
let revoked: string;
let root: string;
let http: Server;
let base: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'flowers-truth-http-'));
  vi.stubEnv('PRODUCT_TRUTH_DIR', root);
  for (const [file, content] of Object.entries({
    'INDEX.md': '# Products\n| share.share-link |',
    'tech-map/INDEX.md': '# Architecture',
    'domains/share/share-link/prd.md': '# Sharing\nDefault expiry is seven days.',
    'catalog/dynamic-config-values.json': '{"expiryDays":7}',
    'catalog/repo-roles.json': '{"owner":"internal"}',
  })) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), content);
  }

  await resetDb();
  const memberId = idOf(await seedPeople(), '吕品');
  for (const scopes of ['read', 'write'] as const) {
    tokens[scopes] = (await mintToken(db, { memberId, label: scopes, scopes })).raw;
  }
  const doomed = await mintToken(db, { memberId, label: 'revoked', scopes: 'read' });
  await revokeToken(db, doomed.id);
  revoked = doomed.raw;

  http = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', base);
    const route = url.pathname === '/mcp' ? all : url.pathname === '/mcp/truth' ? truth : undefined;
    if (!route || (req.method !== 'GET' && req.method !== 'POST')) {
      res.writeHead(route ? 405 : 404).end();
      return;
    }
    try {
      const headers = new Headers();
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        headers.append(req.rawHeaders[i]!, req.rawHeaders[i + 1]!);
      }
      const response = await route[req.method](new Request(url, {
        method: req.method, headers,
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
  if (http?.listening) await new Promise<void>(resolve => http.close(() => resolve()));
  if (root) await rm(root, { recursive: true, force: true });
  await pool.end();
});

async function connect(path: McpPath, token: string) {
  const client = new Client({ name: 'truth-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(path, base), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  }));
  return client;
}

it('requires a valid Bearer token before checking the HTTP method', async () => {
  for (const token of [undefined, revoked]) {
    const response = await fetch(new URL('/mcp/truth', base), {
      method: 'POST', headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
  }
  const response = await fetch(new URL('/mcp/truth', base), {
    headers: { authorization: `Bearer ${tokens.read}` },
  });
  expect(response.status).toBe(405);
  expect(response.headers.get('allow')).toBe('POST');
});

it('registers only the five read-only tools on /mcp/truth', async () => {
  const client = await connect('/mcp/truth', tokens.write);
  try {
    expect(client.getServerVersion()).toEqual({ name: 'flowers-truth', version: '2.0.0' });
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name).sort()).toEqual([...truthNames].sort());
    for (const tool of tools) expect(tool.annotations?.readOnlyHint).toBe(true);
    expect(await client.callTool({ name: 'requirement_list', arguments: {} })).toMatchObject({
      isError: true, content: [{ text: expect.stringContaining('Tool requirement_list not found') }],
    });
  } finally {
    await client.close();
  }
});

it('registers Flowers and truth tools together on /mcp', async () => {
  const client = await connect('/mcp', tokens.write);
  try {
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toEqual(expect.arrayContaining(['requirement_list', ...truthNames]));
  } finally {
    await client.close();
  }
});

it.each(['read', 'write'] as const)('%s tokens can read published product facts', async scope => {
  const client = await connect('/mcp/truth', tokens[scope]);
  try {
    for (const [name, args, expected] of [
      ['truth_overview', {}, 'share.share-link'],
      ['truth_search', { query: 'expiry' }, 'domains/share/share-link/prd.md:L2'],
      ['truth_read_module', { moduleId: 'share.share-link' }, 'Default expiry is seven days.'],
      ['truth_read_config', { file: 'dynamic-config-values.json', query: 'expiryDays' }, 'expiryDays: 7'],
    ] as const) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).toBeFalsy();
      expect(result.content).toMatchObject([{ type: 'text', text: expect.stringContaining(expected) }]);
    }
    const denied = await client.callTool({ name: 'truth_read_config', arguments: { file: 'repo-roles.json' } });
    expect(denied.isError).toBe(true);
  } finally {
    await client.close();
  }
});

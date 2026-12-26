import * as fs from 'node:fs/promises';
import path from 'node:path';
import { AppError } from '../src/core/errors.js';

export const ALLOWED_CATALOG_FILES = [
  'domain-tree.json',
  'dual-stack-resolutions.json',
  'dynamic-config-values.json',
  'tidb-live-config-snapshot.json',
] as const;

type CatalogFile = (typeof ALLOWED_CATALOG_FILES)[number];
const descriptions: Record<CatalogFile, string> = {
  'domain-tree.json': '产品域与模块层级',
  'dual-stack-resolutions.json': '双栈差异及处理结论',
  'dynamic-config-values.json': '动态配置项与取值',
  'tidb-live-config-snapshot.json': 'TiDB 线上配置快照',
};
const moduleFiles = { prd: 'prd.md', changelog: 'changelog.md', manifest: 'manifest.json' } as const;
const techMarkdown = ['INDEX.md', 'redis-lock-matrix.md', 'table-access-matrix.md'];
const techSnapshot = 'tidb-index-snapshot.json';
const techModule = /^modules\/[a-zA-Z0-9._-]+\.md$/;
const slug = /^[a-z0-9-]+$/;
const modulePattern = /^[a-z0-9-]+\.[a-z0-9-]+$/;

function forbidden(): never {
  throw new AppError('forbidden_truth_file', '该事实库路径不允许读取');
}

export async function resolveTruthDir(override?: string) {
  const root = override ?? process.env.PRODUCT_TRUTH_DIR ?? '/opt/123pan/product-truth';
  if (!(await fs.stat(root).catch(() => undefined))?.isDirectory()) {
    throw new AppError('truth_unavailable', '事实库目录不可用');
  }
  return fs.realpath(root);
}

async function safeResolveFile(rootDir: string, relPath: string) {
  if (!relPath || /\.\.|\0|\\/.test(relPath) || path.isAbsolute(relPath)) forbidden();
  const root = await fs.realpath(rootDir);
  const candidate = path.resolve(root, relPath);
  if (path.relative(root, candidate) !== relPath) forbidden();
  const real = await fs.realpath(candidate);
  // Require the same catalog-relative identity, including through directory symlinks.
  if (path.relative(root, real) !== relPath) forbidden();
  return real;
}

function optional<T>(err: unknown, fallback: T): T {
  if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return fallback;
  throw err;
}

async function read(root: string, rel: string) {
  return fs.readFile(await safeResolveFile(root, rel), 'utf8');
}

async function list(root: string, rel: string, dirs = false) {
  try {
    const items = await fs.readdir(await safeResolveFile(root, rel), { withFileTypes: true });
    return items.filter(item => dirs ? item.isDirectory() : item.isFile()).map(item => item.name).sort();
  } catch (err) {
    return optional<string[]>(err, []);
  }
}

export async function readOverview({ domain, truthDir }: { domain?: string; truthDir?: string } = {}) {
  const root = await resolveTruthDir(truthDir);
  const parts = [];
  for (const rel of ['INDEX.md', 'tech-map/INDEX.md']) {
    const content = await read(root, rel).catch(err => optional(err, ''));
    if (!content) continue;
    const body = domain ? content.split(/\r?\n/).filter(line =>
      line.trimStart().startsWith('|') && line.toLowerCase().includes(domain.toLowerCase())).join('\n') : content;
    if (body) parts.push(rel + '\n' + body);
  }
  return parts.join('\n\n') || (domain ? '未匹配到该产品域的模块：' + domain : '暂无事实库索引');
}

type Page = { mode?: 'outline' | 'slice'; section?: string; startLine?: number; endLine?: number };
const heading = /^(#{1,3})\s+(.+)$/;
function linesOf(content: string) {
  const lines = content.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

function bounded(value: number | undefined, fallback: number, max: number) {
  return Math.min(max, Math.max(1, Math.trunc(value ?? fallback) || 1));
}

function clipped(text: string, max: number) {
  const notice = '\n…（输出已截断）';
  return text.length <= max ? text : text.slice(0, max - notice.length) + notice;
}

async function page(root: string, rel: string, opts: Page) {
  const content = await read(root, rel);
  const lines = linesOf(content);
  const header = rel + '（共 ' + lines.length + ' 行）';
  if (opts.mode === 'outline' && rel.endsWith('.json')) {
    return header + '\n顶层键：' + Object.keys(JSON.parse(content) ?? {}).join('、');
  }
  const sections: { title: string; level: number; start: number; end: number }[] = [];
  const open: typeof sections = [];
  if (opts.mode === 'outline' || opts.section) {
    for (const [i, line] of lines.entries()) {
      const match = heading.exec(line);
      if (!match) continue;
      const level = match[1]!.length;
      while (open.length && open.at(-1)!.level >= level) open.pop()!.end = i;
      const section = { title: line, level, start: i + 1, end: lines.length };
      open.push(section);
      sections.push(section);
    }
  }
  if (opts.mode === 'outline') return [header, ...sections.map(s => `[L${s.start}-L${s.end}] ${s.title}`)].join('\n');
  let start = opts.startLine ?? 1;
  let end = opts.endLine ?? start + 199;
  if (opts.section) {
    const query = opts.section.toLowerCase();
    const found = sections.find(s => s.title.toLowerCase().includes(query));
    if (!found) return header + '\n未找到章节：' + opts.section;
    ({ start, end } = found);
  }
  if (!Number.isSafeInteger(start) || start < 1 || !Number.isSafeInteger(end) || end < start) {
    throw new AppError('invalid_input', '行号必须是正整数，结束行不能小于起始行');
  }
  end = Math.min(end, start + 249, lines.length);
  if (start > end) return header + '\n此范围没有内容';
  return `${header} [L${start}-L${end}]\n${lines.slice(start - 1, end).join('\n')}`;
}

export async function readModuleFile(opts: Page & { moduleId: string; file?: keyof typeof moduleFiles; truthDir?: string }) {
  if (!modulePattern.test(opts.moduleId)) throw new AppError('invalid_input', '模块 ID 应为 域名.模块名');
  const file = opts.file ?? 'prd';
  if (!Object.hasOwn(moduleFiles, file)) forbidden();
  return page(await resolveTruthDir(opts.truthDir), 'domains/' + opts.moduleId.replace('.', '/') + '/' + moduleFiles[file], opts);
}

async function techFiles(root: string) {
  const top = (await list(root, 'tech-map')).filter(f => techMarkdown.includes(f) || f === techSnapshot);
  const modules = (await list(root, 'tech-map/modules')).map(f => 'modules/' + f)
    .filter(f => techModule.test(f) && !f.includes('..'));
  return [...top, ...modules];
}

export async function readTechMap(opts: Page & { target?: string; truthDir?: string } = {}) {
  const root = await resolveTruthDir(opts.truthDir);
  const target = opts.target;
  if (!target || target === 'index') {
    return await page(root, 'tech-map/INDEX.md', opts) + '\n可用文件：\n' + (await techFiles(root)).join('\n');
  }
  if (!techMarkdown.includes(target) && target !== techSnapshot && !techModule.test(target)) forbidden();
  return page(root, 'tech-map/' + target, opts);
}

type Search = { query: string; scope?: 'all' | 'domains' | 'tech-map'; domain?: string; moduleId?: string;
  match?: 'all' | 'any'; maxHits?: number; truthDir?: string };

async function* searchFiles(root: string, opts: Search) {
  if (opts.scope !== 'tech-map') {
    for (const d of await list(root, 'domains', true)) {
      if (!slug.test(d) || (opts.domain && opts.domain !== d)) continue;
      for (const m of await list(root, 'domains/' + d, true)) {
        if (!slug.test(m) || (opts.moduleId && opts.moduleId !== d + '.' + m)) continue;
        const dir = 'domains/' + d + '/' + m;
        for (const f of await list(root, dir)) {
          if (f === 'prd.md' || f === 'changelog.md') yield dir + '/' + f;
        }
      }
    }
  }
  if (opts.scope !== 'domains') {
    for (const f of await techFiles(root)) {
      if (!f.endsWith('.md')) continue;
      const id = f.replace(/^modules\//, '').slice(0, -3);
      if (opts.domain && !id.startsWith(opts.domain + '.')) continue;
      if (opts.moduleId && opts.moduleId !== id) continue;
      yield 'tech-map/' + f;
    }
  }
}

export async function searchTruth(opts: Search) {
  const words = opts.query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) throw new AppError('invalid_input', '请输入检索关键词');
  const root = await resolveTruthDir(opts.truthDir);
  const limit = bounded(opts.maxHits, 15, 30);
  const hits: string[] = [];
  for await (const rel of searchFiles(root, opts)) {
    const lines = linesOf(await read(root, rel));
    let section = '文件开头';
    for (const [i, line] of lines.entries()) {
      section = heading.exec(line)?.[2] ?? section;
      const lower = line.toLowerCase();
      const contains = (word: string) => lower.includes(word);
      if (!(opts.match === 'any' ? words.some(contains) : words.every(contains))) continue;
      if (hits.length === limit) return clipped(hits.join('\n\n') + '\n…（命中数已截断）', 16000);
      hits.push(`${rel}:L${i + 1} · ${section}\n${lines.slice(Math.max(0, i - 1), i + 2).join('\n')}`);
      const output = hits.join('\n\n');
      if (output.length > 16000) return clipped(output, 16000);
    }
  }
  return hits.join('\n\n') || '未找到匹配内容';
}

export async function readCatalogConfig(opts: { file?: CatalogFile; query?: string; limit?: number; truthDir?: string } = {}) {
  const root = await resolveTruthDir(opts.truthDir);
  if (opts.file === undefined) {
    const rows = [];
    for (const file of ALLOWED_CATALOG_FILES) {
      const stat = await safeResolveFile(root, 'catalog/' + file).then(p => fs.stat(p)).catch(err => optional(err, undefined));
      rows.push(`${file} — ${descriptions[file]}（${stat ? stat.size + ' 字节' : '文件缺失'}）`);
    }
    return rows.join('\n');
  }
  if (!ALLOWED_CATALOG_FILES.includes(opts.file)) forbidden();
  const data: unknown = JSON.parse(await read(root, 'catalog/' + opts.file));
  const limit = bounded(opts.limit, 20, 50);
  const query = opts.query?.toLowerCase() ?? '';
  if (!query) {
    const entries = Object.entries(data ?? {});
    return clipped(`顶层键（共 ${entries.length} 项）：${entries.slice(0, limit).map(([k]) => k).join('、')}\n`
      + JSON.stringify(Object.fromEntries(entries.slice(0, limit)), null, 2), 12000);
  }
  const hits: string[] = [];
  function visit(value: unknown, prefix: string) {
    if (value === null || typeof value !== 'object') return;
    for (const [key, item] of Object.entries(value)) {
      if (hits.length >= limit) break;
      const name = prefix ? prefix + '.' + key : key;
      if (key.toLowerCase().includes(query) || (typeof item !== 'object' && String(item).toLowerCase().includes(query))) {
        hits.push(name + ': ' + JSON.stringify(item));
      } else visit(item, name);
    }
  }
  visit(data, '');
  return clipped(hits.join('\n') || '未找到匹配配置', 16000);
}

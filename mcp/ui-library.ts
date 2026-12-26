import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { AppError } from '../src/core/errors.js';
import { ensureDataRoot } from '../src/core/runtime-dir.js';
import { resolveUiBaselineDir } from './ui-store.js';

/**
 * `/ui-library` 画廊与「发版待确认」审核台的存储层。
 *
 * 两块数据，两条边界：
 * - **底图库**：只读 `ui-baseline/library/catalog_index.json` 与其中登记的 PNG / HTML；
 *   唯一的写入口是 `applyPendingBatch`（审核通过后把候选图盖回母版）。
 * - **待确认区**：`<数据根>/ui-sync-pending/<batchId>/`，由发版换新器写入，Flowers 只读，
 *   并在审核后落一份 `status.json`。目录形状见下方注释。
 *
 * 与 `ui-store.ts` 同一条规矩：这里不 import `app/*`，路径一律过 `path.relative` 围栏，
 * 候选包里的绝对路径**一个都不信**，只取 basename 再拼回本批次目录。
 */

/**
 * 待确认批次目录（发版换新器的输出合同）：
 *
 * ```
 * ui-sync-pending/<batchId>/
 *   diff-summary.json                     sync_release_diff.py --auto 的汇总
 *   before/<png>  after/<png>  diff/<png> 旧图 / 候选新图 / 红框差异
 *   candidates/<sceneId>-<kind>.html      可选：候选新 HTML（kind = context | card）
 *   incremental-diff-figma-bundle.json    可选：Figma 增量包
 *   status.json                           Flowers 审核后写入
 * ```
 */

export const BATCH_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/;
const FIGMA_BUNDLE = 'incremental-diff-figma-bundle.json';

export const END_LABELS: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'desktop', label: 'Web 桌面' },
  { id: 'mobile-h5', label: '移动 H5' },
  { id: 'app-native', label: 'App 原生' },
  { id: 'miniapp', label: '小程序' },
  { id: 'admin', label: '管理后台' },
  { id: 'sites', label: '官网边缘' },
  { id: 'tv', label: 'TV 大屏' },
];

const END_GROUP_LABELS: Record<string, string> = {
  DESK: '桌面',
  MOB: '移动',
  MP: '小程序',
  MGR: '后台',
  TV: '大屏',
};

type RawScene = {
  id?: unknown;
  label?: unknown;
  end?: unknown;
  page_name?: unknown;
  route?: unknown;
  is_modal?: unknown;
  viewport?: { width?: unknown; height?: unknown };
  card_size?: { width?: unknown; height?: unknown } | null;
  context_html?: unknown;
  card_html?: unknown;
  context_png_2x?: unknown;
  card_png_2x?: unknown;
  components?: Array<{ id?: unknown; name?: unknown }>;
};

type RawTemplate = {
  template_id?: unknown;
  name?: unknown;
  end_group?: unknown;
  tier?: unknown;
  level?: unknown;
  position?: unknown;
  tone?: unknown;
  sample_title?: unknown;
  sample_body?: unknown;
  usage_rule?: unknown;
  sample_buttons?: Array<{ label?: unknown }>;
};

export type LibraryScene = {
  id: string;
  label: string;
  end: string;
  pageName: string;
  route: string | null;
  isModal: boolean;
  width: number;
  height: number;
  contextPng: string | null;
  contextHtml: string | null;
  cardPng: string | null;
  cardHtml: string | null;
  components: string[];
};

export type LibraryTemplate = {
  id: string;
  name: string;
  endGroup: string;
  endGroupLabel: string;
  tier: string;
  level: string;
  position: string;
  tone: string;
  title: string;
  body: string;
  rule: string;
  buttons: string[];
};

export type LibraryView = {
  scenes: LibraryScene[];
  templates: LibraryTemplate[];
  ends: Array<{ id: string; label: string; count: number }>;
};

const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
const optStr = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `path.relative` 围栏：结果必须严格落在 root 内，且不是 root 本身。 */
function inside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function readCatalog(baselineDir: string): { scenes: RawScene[]; templates: RawTemplate[] } {
  const raw: unknown = JSON.parse(readFileSync(path.join(baselineDir, 'library', 'catalog_index.json'), 'utf8'));
  if (!isRecord(raw)) return { scenes: [], templates: [] };
  return {
    scenes: Array.isArray(raw.scenes) ? (raw.scenes as RawScene[]) : [],
    templates: Array.isArray(raw.prompt_templates) ? (raw.prompt_templates as RawTemplate[]) : [],
  };
}

/** 库内相对路径只接受 `library/` 开头、且落在库目录内的；否则当作没有。 */
function libraryPath(baselineDir: string, value: unknown): string | null {
  const rel = optStr(value);
  if (rel === null || !rel.startsWith('library/')) return null;
  return inside(path.join(baselineDir, 'library'), path.resolve(baselineDir, rel)) ? rel : null;
}

export function readLibraryView(): LibraryView {
  const baselineDir = resolveUiBaselineDir();
  const catalog = readCatalog(baselineDir);
  const scenes: LibraryScene[] = [];
  for (const scene of catalog.scenes) {
    const id = str(scene.id);
    if (id === '') continue;
    const card = isRecord(scene.card_size) ? scene.card_size : null;
    const isModal = scene.is_modal === true;
    scenes.push({
      id,
      label: str(scene.label) || id,
      end: str(scene.end),
      pageName: str(scene.page_name),
      route: optStr(scene.route),
      isModal,
      width: isModal && card !== null ? num(card.width) : num(scene.viewport?.width),
      height: isModal && card !== null ? num(card.height) : num(scene.viewport?.height),
      contextPng: libraryPath(baselineDir, scene.context_png_2x),
      contextHtml: libraryPath(baselineDir, scene.context_html),
      cardPng: libraryPath(baselineDir, scene.card_png_2x),
      cardHtml: libraryPath(baselineDir, scene.card_html),
      components: (Array.isArray(scene.components) ? scene.components : [])
        .map((component) => str(component?.name))
        .filter((name) => name !== ''),
    });
  }
  const templates: LibraryTemplate[] = catalog.templates
    .filter((template) => str(template.template_id) !== '')
    .map((template) => ({
      id: str(template.template_id),
      name: str(template.name),
      endGroup: str(template.end_group),
      endGroupLabel: END_GROUP_LABELS[str(template.end_group)] ?? str(template.end_group),
      tier: str(template.tier),
      level: str(template.level),
      position: str(template.position),
      tone: str(template.tone),
      title: str(template.sample_title),
      body: str(template.sample_body),
      rule: str(template.usage_rule),
      buttons: (Array.isArray(template.sample_buttons) ? template.sample_buttons : [])
        .map((button) => str(button?.label))
        .filter((label) => label !== ''),
    }));
  const ends = END_LABELS.map((end) => ({
    ...end,
    count: scenes.filter((scene) => scene.end === end.id).length,
  }));
  return { scenes, templates, ends };
}

// ── 待确认区 ─────────────────────────────────────────────

export type PendingState = 'pending' | 'applied' | 'ignored';

export type PendingBoard = {
  sceneId: string;
  kind: 'context' | 'card';
  name: string;
  changedPixels: number | null;
  ratioPct: number | null;
  before: string | null;
  after: string | null;
  diff: string | null;
  candidateHtml: string | null;
};

export type PendingBatch = {
  id: string;
  createdAt: string;
  repos: Array<{ name: string; base: string; head: string; files: number }>;
  boards: PendingBoard[];
  figmaBundle: string | null;
  state: PendingState;
  decidedBy: string | null;
  decidedAt: string | null;
};

export function resolveUiPendingRoot(): string {
  const root = path.join(ensureDataRoot().root, 'ui-sync-pending');
  mkdirSync(root, { recursive: true });
  return root;
}

function batchDirOf(batchId: string): string {
  if (!BATCH_ID_RE.test(batchId)) throw new AppError('invalid_input', '批次编号不合法');
  const root = resolveUiPendingRoot();
  const dir = path.join(root, batchId);
  if (!inside(root, dir) || !existsSync(path.join(dir, 'diff-summary.json'))) {
    throw new AppError('not_found', '这个批次不存在');
  }
  return dir;
}

/** 候选包里的路径只取 basename，再拼回 `<批次>/<folder>/`；文件不在就当没有。 */
function batchFile(dir: string, folder: string, value: unknown): string | null {
  const raw = optStr(value);
  if (raw === null) return null;
  const name = path.basename(raw.replace(/\\/g, '/'));
  if (name === '' || name === '.' || name === '..') return null;
  const file = path.join(dir, folder, name);
  if (!inside(dir, file) || !existsSync(file)) return null;
  return `${folder}/${name}`;
}

function readStatus(dir: string): { state: PendingState; by: string | null; at: string | null } {
  try {
    const raw: unknown = JSON.parse(readFileSync(path.join(dir, 'status.json'), 'utf8'));
    if (isRecord(raw) && (raw.state === 'applied' || raw.state === 'ignored')) {
      return { state: raw.state, by: optStr(raw.by), at: optStr(raw.at) };
    }
  } catch {
    // 没有 status.json 就是还没审。
  }
  return { state: 'pending', by: null, at: null };
}

function readBatch(batchId: string, dir: string): PendingBatch {
  const summaryFile = path.join(dir, 'diff-summary.json');
  const raw: unknown = JSON.parse(readFileSync(summaryFile, 'utf8'));
  const summary = isRecord(raw) ? raw : {};
  const bases = isRecord(summary.baseCommits) ? summary.baseCommits : {};
  const heads = isRecord(summary.headCommits) ? summary.headCommits : {};
  const files = isRecord(summary.changedFilesByRepo) ? summary.changedFilesByRepo : {};
  const repos = Object.keys(files).map((name) => ({
    name,
    base: str(bases[name]).slice(0, 8),
    head: str(heads[name]).slice(0, 8),
    files: Array.isArray(files[name]) ? (files[name] as unknown[]).length : 0,
  }));
  const boards: PendingBoard[] = (Array.isArray(summary.boards) ? summary.boards : [])
    .filter(isRecord)
    .map((board) => {
      const sceneId = str(board.sceneId);
      const kind: 'context' | 'card' = board.kind === 'card' ? 'card' : 'context';
      const candidate = path.join(dir, 'candidates', `${sceneId}-${kind}.html`);
      return {
        sceneId,
        kind,
        name: str(board.name) || sceneId,
        changedPixels: typeof board.changed_pixels === 'number' ? board.changed_pixels : null,
        ratioPct: typeof board.diff_ratio_pct === 'number' ? board.diff_ratio_pct : null,
        before: batchFile(dir, 'before', board.before),
        after: batchFile(dir, 'after', board.after),
        diff: batchFile(dir, 'diff', board.diff),
        candidateHtml: sceneId !== '' && inside(dir, candidate) && existsSync(candidate)
          ? `candidates/${sceneId}-${kind}.html`
          : null,
      };
    })
    .filter((board) => board.sceneId !== '');
  const status = readStatus(dir);
  return {
    id: batchId,
    createdAt: statSync(summaryFile).mtime.toISOString(),
    repos,
    boards,
    figmaBundle: existsSync(path.join(dir, FIGMA_BUNDLE)) ? FIGMA_BUNDLE : null,
    state: status.state,
    decidedBy: status.by,
    decidedAt: status.at,
  };
}

/** 全部批次，新的在前；单个批次读坏了就跳过，不拖垮整页。 */
export function listPendingBatches(): PendingBatch[] {
  const root = resolveUiPendingRoot();
  const out: PendingBatch[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !BATCH_ID_RE.test(entry.name)) continue;
    const dir = path.join(root, entry.name);
    if (!existsSync(path.join(dir, 'diff-summary.json'))) continue;
    try {
      out.push(readBatch(entry.name, dir));
    } catch {
      // 坏批次不展示。
    }
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function writeStatus(dir: string, state: 'applied' | 'ignored', by: string, extra: Record<string, unknown> = {}): void {
  const file = path.join(dir, 'status.json');
  const temp = `${file}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ state, by, at: new Date().toISOString(), ...extra }, null, 2)}\n`);
  renameSync(temp, file);
}

function copyOver(source: string, target: string): void {
  mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.tmp-${process.pid}`;
  copyFileSync(source, temp);
  renameSync(temp, target);
}

function openBatch(batchId: string): { dir: string; batch: PendingBatch } {
  const dir = batchDirOf(batchId);
  const batch = readBatch(batchId, dir);
  if (batch.state !== 'pending') throw new AppError('ui_pending_decided', '这个批次已经处理过了');
  return { dir, batch };
}

/**
 * 确认换新：把候选新图（及可选的候选 HTML）盖回底图库，然后落 `status.json`。
 *
 * 目标路径**只从 catalog 取**（场景登记的 `context_png_2x` / `card_png_2x`），不用候选包里
 * 的 `libraryPng`——候选包是机器写的，不能决定 Flowers 往哪里写文件。
 */
export function applyPendingBatch(batchId: string, actorName: string): { applied: number } {
  const { dir, batch } = openBatch(batchId);
  const baselineDir = resolveUiBaselineDir();
  const libraryRoot = path.join(baselineDir, 'library');
  const scenes = new Map(readLibraryView().scenes.map((scene) => [scene.id, scene]));
  const plan: Array<{ source: string; target: string }> = [];
  for (const board of batch.boards) {
    if (board.after === null) continue;
    const scene = scenes.get(board.sceneId);
    if (scene === undefined) continue;
    const png = board.kind === 'card' ? scene.cardPng : scene.contextPng;
    if (png !== null) plan.push({ source: path.join(dir, board.after), target: path.resolve(baselineDir, png) });
    const html = board.kind === 'card' ? scene.cardHtml : scene.contextHtml;
    if (html !== null && board.candidateHtml !== null) {
      plan.push({ source: path.join(dir, board.candidateHtml), target: path.resolve(baselineDir, html) });
    }
  }
  if (plan.length === 0) throw new AppError('invalid_input', '这个批次没有可换新的底图');
  for (const step of plan) {
    if (!inside(libraryRoot, step.target) || !inside(dir, step.source)) {
      throw new AppError('invalid_input', '文件路径越界');
    }
  }
  for (const step of plan) copyOver(step.source, step.target);
  writeStatus(dir, 'applied', actorName, { files: plan.length });
  return { applied: plan.length };
}

export function ignorePendingBatch(batchId: string, actorName: string): void {
  const { dir } = openBatch(batchId);
  writeStatus(dir, 'ignored', actorName);
}

// ── 静态资源 ─────────────────────────────────────────────

export type UiLibraryAsset = { file: string; type: 'html' | 'png' | 'figma' };

function unsafe(segment: string): boolean {
  return segment === '' || segment === '.' || segment === '..' || segment.includes('/')
    || segment.includes('\\') || segment.includes('\u0000') || path.isAbsolute(segment);
}

/** 逐段解码最多两层：识破 `..%2F` 与 `%252e%252e` 两种折法。 */
function decodeSegment(raw: string): string | null {
  let decoded = raw;
  for (let i = 0; i < 2; i += 1) {
    try {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    } catch {
      break;
    }
  }
  return unsafe(decoded) ? null : decoded;
}

function existingFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * `/ui-library/assets/...` 的解析：
 * - `library/<...>.png|.html` → 底图库里的文件；
 * - `pending/<batchId>/{before,after,diff}/<x>.png`、`pending/<batchId>/candidates/<x>.html`、
 *   `pending/<batchId>/incremental-diff-figma-bundle.json` → 待确认区。
 * `diff-summary.json` / `status.json` 不出门：前者含服务器绝对路径，后者含成员名。
 */
export function resolveUiLibraryAsset(rawSegments: string[]): UiLibraryAsset | null {
  const segments: string[] = [];
  for (const raw of rawSegments) {
    const decoded = decodeSegment(raw);
    if (decoded === null) return null;
    segments.push(decoded);
  }
  const [scope, ...rest] = segments;
  const name = rest[rest.length - 1] ?? '';
  const ext = path.extname(name).toLowerCase();

  if (scope === 'library') {
    if (rest.length === 0 || (ext !== '.png' && ext !== '.html')) return null;
    let baselineDir: string;
    try {
      baselineDir = resolveUiBaselineDir();
    } catch {
      return null;
    }
    const root = path.join(baselineDir, 'library');
    const file = path.resolve(root, ...rest);
    if (!inside(root, file) || !existingFile(file)) return null;
    return { file, type: ext === '.png' ? 'png' : 'html' };
  }

  if (scope === 'pending') {
    const [batchId, ...inner] = rest;
    if (batchId === undefined || !BATCH_ID_RE.test(batchId)) return null;
    const root = resolveUiPendingRoot();
    let type: UiLibraryAsset['type'];
    if (inner.length === 1 && inner[0] === FIGMA_BUNDLE) type = 'figma';
    else if (inner.length === 2 && ['before', 'after', 'diff'].includes(inner[0]!) && ext === '.png') type = 'png';
    else if (inner.length === 2 && inner[0] === 'candidates' && ext === '.html') type = 'html';
    else return null;
    const file = path.resolve(root, batchId, ...inner);
    if (!inside(root, file) || !existingFile(file)) return null;
    return { file, type };
  }

  return null;
}

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { readdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { sql } from 'drizzle-orm';

import type { Db } from '../src/db/client.js';
import { AppError } from '../src/core/errors.js';
import { ensureDataRoot } from '../src/core/runtime-dir.js';
import { uploadArtifact } from '../src/core/uemaster/upload.js';
import type { Identity } from './tokens.js';

/**
 * UI 底图库与专享预览产物的存储层。
 *
 * 与 `truth-store.ts` 同一条边界：这里只管磁盘、目录围栏与脚本调用，不 import `app/*`
 * （`tsconfig.mcp.json` 排除了 `app`，这里 import 会让 `npm run mcp:build` 直接红）。
 */

export type UiSceneViewport = { width: number; height: number };

type UiCatalogScene = {
  id: string;
  label?: string;
  end?: string;
  route?: string | null;
  page_name?: string;
  is_modal?: boolean;
  slots?: string[];
  components?: Array<{ id?: string; name?: string }>;
  viewport?: UiSceneViewport;
};

type UiCatalogTemplate = {
  template_id: string;
  name?: string;
  tier?: string;
  end_group?: string;
  level?: string;
  position?: string;
  tone?: string;
  sample_title?: string;
  sample_body?: string;
  usage_rule?: string;
  applicable_ends?: string[];
  sample_buttons?: Array<{ label?: string }>;
};

type UiCatalog = {
  scenes?: UiCatalogScene[];
  prompt_templates?: UiCatalogTemplate[];
};

const END_GROUP: Record<string, string> = {
  desktop: 'DESK',
  'mobile-h5': 'MOB',
  'app-native': 'MOB',
  miniapp: 'MP',
  admin: 'MGR',
  sites: 'DESK',
  tv: 'TV',
};

const DRAFT_ID_RE = /^[a-z0-9][a-z0-9_-]{2,47}$/;
const SCREEN_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/;

const RENDER_TIMEOUT_MS = 30_000;
const RENDER_QUEUE_LIMIT = 8;
const PRUNE_INTERVAL_MS = 10 * 60 * 1000;
const PRUNE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const BASELINE_CANDIDATES = ['/opt/123pan/ui-baseline', '/Users/silas/Downloads/123pan/ui-baseline'];

/** 进程内是否有一个渲染任务在跑；同一时刻只允许一个，避免无头浏览器把服务器 OOM。 */
let renderActive = false;
const renderQueue: Array<() => void> = [];
let lastPruneAt = 0;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `path.relative` 围栏：结果必须严格落在 root 内，且不是 root 本身。 */
function inside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function fenced(root: string, target: string): string {
  const abs = path.resolve(root, target);
  if (!inside(root, abs)) throw new AppError('invalid_input', '文件路径越界');
  return abs;
}

function newDraftId(): string {
  const now = new Date();
  const ymd = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
  return `ui-${ymd}-${randomBytes(3).toString('hex')}`;
}

export function resolveUiBaselineDir(override?: string): string {
  const candidates: Array<string | undefined> = [
    override,
    process.env.UI_BASELINE_DIR,
    ...BASELINE_CANDIDATES,
  ];
  for (const candidate of candidates) {
    const dir = candidate?.trim();
    if (dir === undefined || dir === '') continue;
    if (existsSync(path.join(dir, 'library', 'catalog_index.json'))) return path.resolve(dir);
  }
  throw new AppError('ui_baseline_unavailable', 'UI 底图库目录不可用');
}

export function resolveUiPreviewRoot(): string {
  const root = path.join(ensureDataRoot().root, 'ui-previews');
  mkdirSync(root, { recursive: true });
  return root;
}

function draftDirOf(draftId: string, create: boolean): string {
  const root = resolveUiPreviewRoot();
  const dir = path.join(root, draftId);
  if (!inside(root, dir)) throw new AppError('invalid_input', '草稿 ID 不合法');
  if (create) mkdirSync(dir, { recursive: true });
  return dir;
}

function normalizeDraftId(value: string | undefined): string {
  const id = value?.trim() ?? '';
  if (id === '') return newDraftId();
  if (!DRAFT_ID_RE.test(id)) {
    throw new AppError('invalid_input', '草稿 ID 只能包含小写字母、数字、下划线和连字符，长度 3 到 48 位');
  }
  return id;
}

function requireDraftId(value: string | undefined): string {
  const id = value?.trim() ?? '';
  if (id === '') throw new AppError('invalid_input', '缺少草稿 ID');
  if (!DRAFT_ID_RE.test(id)) {
    throw new AppError('invalid_input', '草稿 ID 只能包含小写字母、数字、下划线和连字符，长度 3 到 48 位');
  }
  return id;
}

function requireScreenId(value: string | undefined, label = '屏幕 ID'): string {
  const id = value?.trim() ?? '';
  if (!SCREEN_ID_RE.test(id)) {
    throw new AppError('invalid_input', `${label}只能包含字母、数字、下划线和连字符，长度 1 到 48 位`);
  }
  return id;
}

/** 进程内每 10 分钟最多触发一次异步清理；所有错误静默忽略。 */
function maybePruneExpiredUiDrafts(): void {
  const now = Date.now();
  if (now - lastPruneAt < PRUNE_INTERVAL_MS) return;
  lastPruneAt = now;
  void pruneExpiredUiDrafts().catch(() => undefined);
}

export async function pruneExpiredUiDrafts(now: number = Date.now()): Promise<void> {
  try {
    const root = resolveUiPreviewRoot();
    const entries = await readdir(root, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !DRAFT_ID_RE.test(entry.name)) continue;
      const dir = path.join(root, entry.name);
      const metaFile = path.join(dir, 'meta.json');
      try {
        const info = await stat(metaFile);
        if (now - info.mtimeMs <= PRUNE_MAX_AGE_MS) continue;
        const raw = await readFile(metaFile, 'utf8');
        const meta: unknown = JSON.parse(raw);
        if (isRecord(meta) && meta.pinned === true) continue;
        await rm(dir, { recursive: true, force: true });
      } catch {
        // 单个草稿的读写失败不影响其它草稿。
      }
    }
  } catch {
    // 清理是顺带的，任何失败都不该影响主流程。
  }
}

function enqueueRender<T>(task: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const run = (): void => {
      renderActive = true;
      task().then(resolve, reject).finally(() => {
        renderActive = false;
        const next = renderQueue.shift();
        if (next !== undefined) next();
      });
    };
    if (!renderActive) {
      run();
      return;
    }
    if (renderQueue.length >= RENDER_QUEUE_LIMIT) {
      reject(new AppError('ui_render_busy', '渲染队列已满，请稍后再试'));
      return;
    }
    renderQueue.push(run);
  });
}

/** 从脚本 stderr / 错误对象里提取一行干净的失败原因，不带堆栈和路径噪音。 */
function cleanScriptError(error: unknown, stderr: string): string {
  const clean = (line: string): string => line
    .replace(/^\s*(?:Uncaught\s+)?(?:Error|TypeError|RangeError|SyntaxError):\s*/i, '')
    .trim();
  const lines = stderr.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
  const isNoise = (line: string): boolean =>
    /^at\s/.test(line) || /^Node\.js\b/.test(line) || /^node:internal\//.test(line);
  for (const line of lines) {
    if (isNoise(line)) continue;
    if (/^(?:Uncaught\s+)?(?:Error|TypeError|RangeError|SyntaxError):/i.test(line)) return clean(line);
  }
  for (const line of lines) {
    if (!isNoise(line)) return clean(line);
  }
  const raw = error instanceof Error ? error.message : String(error ?? '');
  const first = raw.split(/\r?\n/).map((line) => line.trim()).find((line) => line !== '');
  return clean(first ?? '渲染失败');
}

function runRenderScript(baselineDir: string, scriptName: string, args: string[]): Promise<string> {
  return enqueueRender(() => new Promise<string>((resolve, reject) => {
    const script = path.join(baselineDir, 'scripts', scriptName);
    execFile(
      process.execPath,
      [script, ...args],
      { cwd: baselineDir, timeout: RENDER_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const out = Buffer.isBuffer(stdout) ? stdout.toString('utf8') : String(stdout ?? '');
        const errOut = Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr ?? '');
        if (error === null) {
          resolve(out);
          return;
        }
        const code = (error as NodeJS.ErrnoException).code;
        const timedOut = error.killed || code === 'ETIMEDOUT' || /timed?\s*out/i.test(error.message);
        reject(new AppError(
          'ui_compose_failed',
          timedOut ? '渲染超时，请稍后重试' : cleanScriptError(error, errOut),
        ));
      },
    );
  }));
}

function readCatalog(baselineDir: string): UiCatalog {
  const file = path.join(baselineDir, 'library', 'catalog_index.json');
  const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
  return isRecord(raw) ? (raw as unknown as UiCatalog) : {};
}

export type SearchUiBaselineInput = {
  query?: string;
  end?: string;
  tier?: string;
  limit?: number;
  origin: string;
};

export function searchUiBaseline(input: SearchUiBaselineInput): {
  scenes: Array<Record<string, unknown>>;
  prompt_templates: Array<Record<string, unknown>>;
} {
  const baselineDir = resolveUiBaselineDir();
  const catalog = readCatalog(baselineDir);
  const query = (input.query ?? '').trim().toLowerCase();
  const wildcard = query === '' || query === '*';
  const limit = Math.min(30, Math.max(1, Math.floor(input.limit ?? 12)));
  const origin = input.origin;
  const matches = (...values: Array<string | null | undefined>): boolean =>
    wildcard || values.some((value) => typeof value === 'string' && value.toLowerCase().includes(query));

  const scenes = (Array.isArray(catalog.scenes) ? catalog.scenes : [])
    .filter((scene) => {
      if (input.end !== undefined && input.end !== '' && scene.end !== input.end) return false;
      const components = Array.isArray(scene.components) ? scene.components : [];
      return matches(
        scene.id,
        scene.label,
        scene.route,
        scene.page_name,
        ...components.flatMap((component) => [component.id, component.name]),
      );
    })
    .slice(0, limit)
    .map((scene) => ({
      id: scene.id,
      label: scene.label ?? '',
      end: scene.end ?? '',
      route: scene.route ?? null,
      page_name: scene.page_name ?? '',
      is_modal: scene.is_modal === true,
      slots: Array.isArray(scene.slots) ? scene.slots : [],
      gallery_url: `${origin}/ui-library?scene=${scene.id}`,
    }));

  const endGroup = input.end !== undefined && input.end !== '' ? END_GROUP[input.end] : undefined;
  const templates = (Array.isArray(catalog.prompt_templates) ? catalog.prompt_templates : [])
    .filter((template) => {
      if (input.end !== undefined && input.end !== '') {
        if (endGroup === undefined || template.end_group !== endGroup) return false;
      }
      if (input.tier !== undefined && input.tier !== '' && template.tier !== input.tier) return false;
      const buttons = Array.isArray(template.sample_buttons) ? template.sample_buttons : [];
      const ends = Array.isArray(template.applicable_ends) ? template.applicable_ends : [];
      return matches(
        template.template_id,
        template.name,
        template.level,
        template.position,
        template.tier,
        template.tone,
        template.sample_title,
        template.sample_body,
        template.usage_rule,
        ...ends,
        ...buttons.map((button) => button.label),
      );
    })
    .slice(0, limit)
    .map((template) => ({
      template_id: template.template_id,
      name: template.name ?? '',
      tier: template.tier ?? '',
      end_group: template.end_group ?? '',
    }));

  return { scenes, prompt_templates: templates };
}

type ScreenMeta = {
  id: string;
  label: string;
  sceneId: string;
  viewport: UiSceneViewport;
  htmlFile: string;
  png2xFile: string | null;
  cardHtmlFile: string | null;
  cardPng2xFile: string | null;
  figmaBundleFile: string | null;
  injectedTemplates: string[];
  interactiveTargets: unknown[];
  updatedAt: string;
};

type FlowMeta = {
  title: string;
  initial: string;
  htmlFile: string;
  screenIds: string[];
  transitionCount: number;
  updatedAt: string;
};

type DraftMeta = {
  draftId: string;
  title: string;
  pinned: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  screens: Record<string, ScreenMeta>;
  flow?: FlowMeta;
};

function defaultMeta(draftId: string, member: string): DraftMeta {
  const now = new Date().toISOString();
  return {
    draftId,
    title: draftId,
    pinned: false,
    createdBy: member,
    createdAt: now,
    updatedAt: now,
    screens: {},
  };
}

function readMeta(draftDir: string, draftId: string, member: string): DraftMeta {
  const file = fenced(draftDir, 'meta.json');
  if (!existsSync(file)) return defaultMeta(draftId, member);
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!isRecord(raw)) return defaultMeta(draftId, member);
    const base = defaultMeta(draftId, member);
    const screens = isRecord(raw.screens)
      ? (raw.screens as unknown as Record<string, ScreenMeta>)
      : {};
    return {
      draftId,
      title: typeof raw.title === 'string' && raw.title !== '' ? raw.title : base.title,
      pinned: raw.pinned === true,
      createdBy: typeof raw.createdBy === 'string' && raw.createdBy !== '' ? raw.createdBy : member,
      createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : base.createdAt,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : base.updatedAt,
      screens,
      ...(isRecord(raw.flow) ? { flow: raw.flow as unknown as FlowMeta } : {}),
    };
  } catch {
    return defaultMeta(draftId, member);
  }
}

/** 草稿只允许创建者继续写，防止同名 draftId 覆盖别人的稿子。 */
function assertOwner(draftDir: string, meta: DraftMeta, member: string): void {
  if (existsSync(path.join(draftDir, 'meta.json')) && meta.createdBy !== member) {
    throw new AppError('forbidden', `草稿 ${meta.draftId} 属于 ${meta.createdBy}，请换一个 draftId`);
  }
}

function writeMeta(draftDir: string, meta: DraftMeta): void {
  const file = fenced(draftDir, 'meta.json');
  writeFileSync(file, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
}

function deliveryRelative(draftDir: string, raw: unknown, fallback: string | null): string | null {
  if (raw === null) return null;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(draftDir, raw);
    if (!inside(draftDir, abs)) return null;
    const rel = path.relative(draftDir, abs);
    return path.basename(rel);
  }
  if (fallback !== null && existsSync(path.join(draftDir, fallback))) return fallback;
  return null;
}

export type UiComposeScreenInput = {
  draftId?: string;
  screenId?: string;
  name?: string;
  sceneId?: string;
  scene?: string;
  label?: string;
  title?: string;
  replaces?: ReadonlyArray<string | { from: string; to: string }>;
  slotHtml?: ReadonlyArray<string | { slot: string; html: string }> | Record<string, string>;
  banner?: { templateId?: string; template?: string; tpl?: string; text: string; action?: string };
  toast?: { templateId?: string; template?: string; tpl?: string; text: string };
  overlay?: {
    templateId?: string;
    template?: string;
    tpl?: string;
    title: string;
    body: string;
    buttons?: string | readonly string[];
    danger?: boolean;
  };
  exportFigma?: boolean;
  skipScreenshot?: boolean;
};

export async function composeUiScreen(
  identity: Identity,
  origin: string,
  input: UiComposeScreenInput,
): Promise<Record<string, unknown>> {
  maybePruneExpiredUiDrafts();
  const draftId = normalizeDraftId(input.draftId);
  const screenId = requireScreenId(input.screenId ?? input.name);
  const sceneId = (input.sceneId ?? input.scene ?? '').trim();
  if (sceneId === '') throw new AppError('invalid_input', '缺少场景 ID');
  const baselineDir = resolveUiBaselineDir();
  const draftDir = draftDirOf(draftId, true);
  assertOwner(draftDir, readMeta(draftDir, draftId, identity.member), identity.member);

  const args: string[] = ['compose', '--scene', sceneId, '--out-dir', draftDir, '--name', screenId];
  for (const replace of input.replaces ?? []) {
    args.push('--replace', typeof replace === 'string' ? replace : `${replace.from}=>${replace.to}`);
  }
  const slotHtml = input.slotHtml;
  if (Array.isArray(slotHtml)) {
    for (const slot of slotHtml) {
      args.push('--slot-html', typeof slot === 'string' ? slot : `${slot.slot}=>${slot.html}`);
    }
  } else if (isRecord(slotHtml)) {
    for (const [slot, html] of Object.entries(slotHtml)) {
      args.push('--slot-html', `${slot}=>${String(html)}`);
    }
  }
  if (input.banner !== undefined) {
    const tpl = input.banner.templateId ?? input.banner.template ?? input.banner.tpl;
    if (tpl !== undefined) args.push('--banner-tpl', tpl);
    args.push('--banner-text', input.banner.text);
    if (input.banner.action !== undefined) args.push('--banner-action', input.banner.action);
  }
  if (input.toast !== undefined) {
    const tpl = input.toast.templateId ?? input.toast.template ?? input.toast.tpl;
    if (tpl !== undefined) args.push('--toast-tpl', tpl);
    args.push('--toast-text', input.toast.text);
  }
  if (input.overlay !== undefined) {
    const tpl = input.overlay.templateId ?? input.overlay.template ?? input.overlay.tpl;
    if (tpl !== undefined) args.push('--overlay-tpl', tpl);
    args.push('--title', input.overlay.title, '--body', input.overlay.body);
    const buttons = input.overlay.buttons;
    if (buttons !== undefined) {
      args.push('--buttons', Array.isArray(buttons) ? buttons.join(',') : String(buttons));
    }
    if (input.overlay.danger === true) args.push('--danger');
  }
  if (input.exportFigma === true) args.push('--export-figma-json');
  if (input.skipScreenshot === true) args.push('--no-shot');

  await runRenderScript(baselineDir, 'author_from_baseline.mjs', args);

  const deliveryFile = fenced(draftDir, `${screenId}.delivery.json`);
  if (!existsSync(deliveryFile)) {
    throw new AppError('ui_compose_failed', '渲染脚本没有生成 delivery 文件');
  }
  let deliveryRaw: unknown;
  try {
    deliveryRaw = JSON.parse(readFileSync(deliveryFile, 'utf8'));
  } catch {
    throw new AppError('ui_compose_failed', 'delivery 文件不是合法 JSON');
  }
  if (!isRecord(deliveryRaw)) throw new AppError('ui_compose_failed', 'delivery 文件格式不正确');
  const delivery = deliveryRaw;

  const htmlFile = deliveryRelative(draftDir, delivery.html_path, `${screenId}.html`);
  if (htmlFile === null) throw new AppError('ui_compose_failed', '渲染脚本没有生成 HTML 页面');
  const png2xFile = deliveryRelative(draftDir, delivery.png_2x_path, `${screenId}@2x.png`);
  const cardHtmlFile = deliveryRelative(draftDir, delivery.card_html_path, `${screenId}-card.html`);
  const cardPng2xFile = deliveryRelative(draftDir, delivery.card_png_2x_path, `${screenId}-card@2x.png`);
  const figmaBundleFile = deliveryRelative(draftDir, delivery.figma_bundle_path, `${screenId}.figma-bundle.json`);

  const viewportRaw = delivery.viewport;
  const viewport: UiSceneViewport = isRecord(viewportRaw)
    && typeof viewportRaw.width === 'number'
    && typeof viewportRaw.height === 'number'
    ? { width: viewportRaw.width, height: viewportRaw.height }
    : { width: 1440, height: 900 };
  const injectedTemplates = Array.isArray(delivery.injected_templates)
    ? delivery.injected_templates.filter((item): item is string => typeof item === 'string')
    : [];
  const interactiveTargets = Array.isArray(delivery.interactive_targets) ? delivery.interactive_targets : [];

  const now = new Date().toISOString();
  const meta = readMeta(draftDir, draftId, identity.member);
  meta.createdBy = meta.createdBy || identity.member;
  meta.updatedAt = now;
  const existing = meta.screens[screenId];
  meta.screens[screenId] = {
    id: screenId,
    label: input.label ?? input.title ?? existing?.label ?? screenId,
    sceneId,
    viewport,
    htmlFile,
    png2xFile,
    cardHtmlFile,
    cardPng2xFile,
    figmaBundleFile,
    injectedTemplates,
    interactiveTargets,
    updatedAt: now,
  };
  writeMeta(draftDir, meta);

  const urlOf = (file: string | null): string | null =>
    file === null ? null : `${origin}/ui-preview/${draftId}/${file}`;
  const result: Record<string, unknown> = {
    draftId,
    screenId,
    htmlUrl: urlOf(htmlFile),
    png2xUrl: urlOf(png2xFile),
    viewport,
    injectedTemplates,
    interactiveTargets,
  };
  if (cardPng2xFile !== null) result.cardPng2xUrl = urlOf(cardPng2xFile);
  if (figmaBundleFile !== null) result.figmaBundleUrl = urlOf(figmaBundleFile);
  return result;
}

export type UiFlowTransitionInput = {
  from: string;
  to?: string;
  action: string;
  selector?: string;
  compId?: string;
  text?: string;
};

export type UiComposeFlowInput = {
  draftId?: string;
  title?: string;
  initialScreenId?: string;
  initial?: string;
  screens?: ReadonlyArray<string | { id: string; label?: string }>;
  transitions?: readonly UiFlowTransitionInput[];
};

export async function composeUiFlow(
  identity: Identity,
  origin: string,
  input: UiComposeFlowInput,
): Promise<Record<string, unknown>> {
  maybePruneExpiredUiDrafts();
  const draftId = requireDraftId(input.draftId);
  const baselineDir = resolveUiBaselineDir();
  const draftDir = draftDirOf(draftId, false);
  if (!existsSync(draftDir)) throw new AppError('not_found', '草稿不存在');
  const meta = readMeta(draftDir, draftId, identity.member);
  assertOwner(draftDir, meta, identity.member);

  const refs = Array.isArray(input.screens) && input.screens.length > 0
    ? input.screens
    : Object.keys(meta.screens).map((id) => ({ id }));
  if (refs.length === 0) throw new AppError('invalid_input', '至少引用一个已生成的屏幕');

  const screens = refs.map((ref) => {
    const rawId = typeof ref === 'string' ? ref : ref.id;
    const id = requireScreenId(rawId);
    const screen = meta.screens[id];
    if (screen === undefined) throw new AppError('not_found', `屏幕 ${id} 尚未生成`);
    const htmlPath = fenced(draftDir, screen.htmlFile);
    if (!existsSync(htmlPath)) throw new AppError('not_found', `屏幕 ${id} 尚未生成`);
    const label = typeof ref === 'string'
      ? screen.label
      : (ref.label ?? screen.label);
    const pngUrl = screen.png2xFile === null
      ? null
      : `${origin}/ui-preview/${draftId}/${screen.png2xFile}`;
    return {
      id,
      label,
      htmlPath,
      pngUrl,
      viewport: screen.viewport,
    };
  });
  const screenIds = new Set(screens.map((screen) => screen.id));
  const initial = (input.initialScreenId ?? input.initial ?? screens[0]?.id ?? '').trim();
  if (!screenIds.has(initial)) throw new AppError('invalid_input', '初始屏幕必须在 screens 中');
  const transitionsInput = input.transitions ?? [];
  for (const transition of transitionsInput) {
    const toMissing = transition.to !== undefined && !screenIds.has(transition.to);
    if (!screenIds.has(transition.from) || toMissing || (transition.action === 'goto' && transition.to === undefined)) {
      throw new AppError('invalid_input', `跳转引用了未生成的屏幕：${transition.from} -> ${transition.to ?? '空'}`);
    }
  }
  const title = (input.title ?? meta.title ?? draftId).trim() || draftId;
  const spec = {
    title,
    initial,
    screens,
    transitions: transitionsInput.map((transition) => ({
      from: transition.from,
      to: transition.to,
      action: transition.action,
      match: {
        selector: transition.selector,
        compId: transition.compId,
        text: transition.text,
      },
    })),
  };
  const specFile = fenced(draftDir, 'flow-spec.json');
  writeFileSync(specFile, `${JSON.stringify(spec, null, 2)}\n`, 'utf8');
  const flowFile = fenced(draftDir, 'flow.html');
  await runRenderScript(baselineDir, 'compose_flow.mjs', ['--spec', specFile, '--out', flowFile]);
  if (!existsSync(flowFile)) throw new AppError('ui_compose_failed', '流程页面未生成');

  const now = new Date().toISOString();
  meta.title = title;
  meta.updatedAt = now;
  meta.flow = {
    title,
    initial,
    htmlFile: 'flow.html',
    screenIds: screens.map((screen) => screen.id),
    transitionCount: spec.transitions.length,
    updatedAt: now,
  };
  writeMeta(draftDir, meta);

  return {
    draftId,
    title,
    flowUrl: `${origin}/ui-preview/${draftId}/flow.html`,
    screenCount: screens.length,
    transitionCount: spec.transitions.length,
    screens: screens.map((screen) => screen.id),
  };
}

export type UiAttachRequirementInput = {
  draftId?: string;
  requirement?: string | number;
  requirementId?: string;
  target?: string;
  stage?: string;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function attachUiDraftToRequirement(
  db: Db,
  identity: Identity,
  origin: string,
  input: UiAttachRequirementInput,
): Promise<Record<string, unknown>> {
  maybePruneExpiredUiDrafts();
  const draftId = requireDraftId(input.draftId);
  const draftDir = draftDirOf(draftId, false);
  if (!existsSync(draftDir)) throw new AppError('not_found', '草稿不存在');

  const target = (input.target ?? 'flow.html').trim();
  if (!target.toLowerCase().endsWith('.html')) {
    throw new AppError('invalid_input', '只能挂载 .html 文件');
  }
  const targetFile = fenced(draftDir, target);
  try {
    const info = await stat(targetFile);
    if (!info.isFile()) throw new AppError('not_found', '目标文件不存在');
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError('not_found', '目标文件不存在');
  }

  const rawRef = input.requirement ?? input.requirementId;
  const ref = rawRef === undefined || rawRef === null ? '' : String(rawRef).trim();
  if (ref === '') throw new AppError('invalid_input', '必须指定需求编号或 UUID');

  let row: { id: string; number: number } | undefined;
  if (UUID_RE.test(ref)) {
    const found = await db.execute<{ id: string; number: number }>(
      sql`select id, number from requirements where id = ${ref} and deleted_at is null`);
    row = found.rows[0];
  } else {
    const match = /^(?:PAN-?)?(\d+)$/i.exec(ref);
    if (match !== null) {
      const number = Number(match[1]);
      if (Number.isSafeInteger(number) && number > 0) {
        const found = await db.execute<{ id: string; number: number }>(
          sql`select id, number from requirements where number = ${number} and deleted_at is null`);
        row = found.rows[0];
      }
    }
  }
  if (row === undefined) throw new AppError('not_found', '需求不存在');

  const stage = (input.stage ?? 'review').trim() || 'review';
  const bytes = new Uint8Array(await readFile(targetFile));
  const uploaded = await uploadArtifact(db, identity.member, {
    requirementId: row.id,
    stage,
    fileName: target,
    bytes,
  });

  const meta = readMeta(draftDir, draftId, identity.member);
  meta.pinned = true;
  meta.updatedAt = new Date().toISOString();
  writeMeta(draftDir, meta);

  const number = `PAN-${Number(row.number)}`;
  return {
    draftId,
    requirementId: row.id,
    number,
    stage: uploaded.stage,
    artifactUrl: `${origin}${uploaded.url}`,
    previewUrl: `${origin}/ui-preview/${draftId}/${target}`,
  };
}

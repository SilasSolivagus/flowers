import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AppError } from '../errors.js';
import { defaultRunner, type Runner } from '../notify/wecom.js';
import { DEFAULT_TIMEOUT_MS, resolveCli } from '../prd/wecom.js';
import { callSheet } from './queue-sheet.js';

export const DEFAULT_CONFIG_SHEET_DOCID = 's3_AFEAz3gEAKMCNXrrlehEqR7WbLzKm_a';
export const DEFAULT_CONFIG_SHEET_ID = 'piZrcZ';
export const DEFAULT_CONFIG_SHEET_URL =
  'https://doc.weixin.qq.com/smartsheet/s3_AFEAz3gEAKMCNXrrlehEqR7WbLzKm_a?scode=ALgASwf6AA0R02q0lcAFEAz3gEAKM';
export const CONFIG_SHEET_PASSED_STATUS_ID = 'st_pre_ok';

export function configSheetUrl(): string {
  return process.env.FLOWERS_CONFIG_SHEET_URL ?? DEFAULT_CONFIG_SHEET_URL;
}

type Requirement = { number: number; title: string };
export type ConfigSheetOptions = { run?: Runner; bin?: string | null; timeoutMs?: number };
export const MAX_CONFIG_SCREENSHOT_BYTES = 2 * 1024 * 1024;
export const MAX_CONFIG_SCREENSHOTS_PER_ROW = 9;
const ALLOWED_IMAGE_EXT: Record<string, string> = {
  '.png': '.png',
  '.jpg': '.jpg',
  '.jpeg': '.jpeg',
  '.webp': '.webp',
};
const MIME_TO_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
};

export type ConfigSheetImage = {
  id: string; title: string; image_url: string; width?: number; height?: number;
};
export type ConfigSheetItem = {
  recordId: string; requirement: string; item: string; platforms: string[];
  location: string; content: string; status: string; remark: string; passed: boolean;
  screenshots: ConfigSheetImage[];
};

function parseImages(cell: unknown): ConfigSheetImage[] {
  if (!Array.isArray(cell)) return [];
  const images: ConfigSheetImage[] = [];
  for (const entry of cell) {
    if (!isObject(entry) || typeof entry.image_url !== 'string' || !entry.image_url.trim()) continue;
    const img: ConfigSheetImage = {
      id: typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : `img_${images.length + 1}`,
      title: typeof entry.title === 'string' ? entry.title : '',
      image_url: entry.image_url.trim(),
    };
    if (typeof entry.width === 'number' && Number.isFinite(entry.width)) img.width = entry.width;
    if (typeof entry.height === 'number' && Number.isFinite(entry.height)) img.height = entry.height;
    images.push(img);
  }
  return images;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parts(cell: unknown): string[] {
  if (Array.isArray(cell)) return cell.flatMap(parts);
  if (typeof cell === 'string') return [cell];
  if (isObject(cell)) return parts(cell.text ?? cell.id);
  return [];
}

function isPassed(cell: unknown): boolean {
  if (Array.isArray(cell)) return cell.some(isPassed);
  if (isObject(cell)) return isPassed(cell.id) || isPassed(cell.text);
  return cell === CONFIG_SHEET_PASSED_STATUS_ID || cell === 'st_prod_ok'
    || cell === '预发已通过' || cell === '线上已复核';
}

export function matchConfigRecords(records: readonly unknown[], req: Requirement): ConfigSheetItem[] {
  const pan = new RegExp(`PAN-${req.number}(?![0-9])`, 'i');
  const items: ConfigSheetItem[] = [];
  for (const record of records) {
    if (!isObject(record) || !isObject(record.values)) {
      throw new AppError('bad_output', '企微配置记录缺少字段');
    }
    const values = record.values;
    const requirement = parts(values['所属需求']).join('').trim();
    if (!pan.test(requirement) && requirement !== req.title.trim()) continue;
    if (typeof record.record_id !== 'string' || !record.record_id) {
      throw new AppError('bad_output', '企微配置项缺少记录编号');
    }
    items.push({
      recordId: record.record_id, requirement,
      item: parts(values['配置项']).join(''), platforms: parts(values['适用端']),
      location: parts(values['配置位置']).join(''), content: parts(values['具体配置内容']).join(''),
      status: parts(values['自检状态']).join('、'), passed: isPassed(values['自检状态']),
      remark: parts(values['备注']).join(''),
      screenshots: parseImages(values['自检截图']),
    });
  }
  return items;
}

function target() {
  return {
    docid: process.env.FLOWERS_CONFIG_SHEET_DOCID ?? DEFAULT_CONFIG_SHEET_DOCID,
    sheet_id: process.env.FLOWERS_CONFIG_SHEET_ID ?? DEFAULT_CONFIG_SHEET_ID,
  };
}

let cache = new Map<string, { records: unknown[]; expires: number }>();

export function clearConfigSheetCache(): void {
  // 已经开始的读取只能写回旧缓存。
  cache = new Map();
}

async function callSmartsheet<T>(
  argv: string[], opts: ConfigSheetOptions, pick: (body: Record<string, unknown>) => T | null,
): Promise<T> {
  const cli = opts.bin == null ? await resolveCli() : { ok: true as const, bin: opts.bin };
  if (!cli.ok) throw new AppError(cli.code, cli.message);
  const result = await callSheet(opts.run ?? defaultRunner, cli.bin, ['smartsheet', ...argv],
    opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, pick);
  if (!result.ok) throw new AppError(result.code, result.message);
  return result.value;
}

async function callRecords<T>(
  argv: string[], opts: ConfigSheetOptions, pick: (body: Record<string, unknown>) => T | null,
): Promise<T> {
  return callSmartsheet(['records', ...argv], opts, pick);
}

async function readRecords(
  sheet: ReturnType<typeof target>, opts: ConfigSheetOptions & { refresh?: boolean },
): Promise<unknown[]> {
  const current = cache;
  const key = JSON.stringify(sheet);
  const entry = current.get(key);
  if (!opts.refresh && entry && entry.expires > Date.now()) return entry.records;

  const records: unknown[] = [];
  let offset = 0;
  for (;;) {
    const argv = ['list', '--docid', sheet.docid, '--sheet-id', sheet.sheet_id, '--limit', '1000'];
    if (offset > 0) argv.push('--offset', String(offset));
    const page = await callRecords(argv, opts, body => Array.isArray(body.records)
      ? { records: body.records, more: body.has_more, next: body.next } : null);
    records.push(...page.records);
    if (!page.more) break;
    const next = Number(page.next);
    if (!Number.isSafeInteger(next) || next <= offset) throw new AppError('bad_output', '企微配置总表分页位置异常');
    offset = next;
  }
  current.set(key, { records, expires: Date.now() + 60_000 });
  return records;
}

export async function listConfigItemsForRequirement(
  req: Requirement, opts: ConfigSheetOptions & { refresh?: boolean } = {},
) {
  const items = matchConfigRecords(await readRecords(target(), opts), req);
  return {
    items, pendingItems: items.filter(item => !item.passed),
    passedItems: items.filter(item => item.passed), sheetUrl: configSheetUrl(),
  };
}

export async function verifyConfigItemsInSheet(
  req: Requirement, recordIds: string[], actor: { name: string; wecomUserId: string | null },
  opts: ConfigSheetOptions = {},
) {
  const sheet = target();
  const items = matchConfigRecords(await readRecords(sheet, { ...opts, refresh: true }), req);
  if (items.length === 0) {
    throw new AppError('config_items_missing', `配置总表中未找到本需求的配置项，请先在总表录入（所属需求含 PAN-${req.number} 或需求标题），或标为「无配置」`);
  }
  const selected = new Set(recordIds);
  const checked = items.filter(item => selected.has(item.recordId));
  if (!selected.size || checked.length !== selected.size) {
    throw new AppError('invalid', '请勾选本需求的配置项');
  }

  const records = checked.map(item => {
    const values: Record<string, unknown> = { 自检状态: [{ id: CONFIG_SHEET_PASSED_STATUS_ID, text: '预发已通过' }] };
    if (actor.wecomUserId) {
      values['操作人'] = [{ user_id: actor.wecomUserId }];
    } else {
      const note = `Flowers确认人：${actor.name}`;
      if (!item.remark.split(/\r?\n/).includes(note)) {
        const text = item.remark ? `${item.remark}\n${note}` : note;
        values['备注'] = [{ type: 'text', text }];
      }
    }
    return { record_id: item.recordId, values };
  });
  const payload = { ...sheet, key_type: 'CELL_VALUE_KEY_TYPE_FIELD_TITLE', records };
  await callRecords(['update', '--json', JSON.stringify(payload)], opts,
    body => Number(body.errcode) === 0 && body.errcode != null ? true : null);
  clearConfigSheetCache();
  const remainingItems = items.filter(item => !item.passed && !selected.has(item.recordId));
  return { updatedCount: records.length, totalCount: items.length, remainingItems,
    allPassed: remainingItems.length === 0, sheetUrl: configSheetUrl() };
}

function resolveImageExt(fileName: string, mimeType?: string): string {
  const byName = ALLOWED_IMAGE_EXT[path.extname(fileName.trim()).toLowerCase()];
  if (byName) return byName;
  const byMime = mimeType ? MIME_TO_EXT[mimeType.trim().toLowerCase()] : undefined;
  if (byMime) return byMime;
  throw new AppError('invalid_file', '仅支持 png / jpg / jpeg / webp 格式图片');
}

export async function uploadConfigScreenshotInSheet(
  req: Requirement,
  recordId: string,
  file: { fileName: string; bytes: Uint8Array; mimeType?: string },
  opts: ConfigSheetOptions = {},
) {
  const cleanRecordId = recordId.trim();
  if (!cleanRecordId) throw new AppError('invalid', '请提供配置项的记录编号');
  const ext = resolveImageExt(file.fileName, file.mimeType);
  if (!file.bytes || file.bytes.byteLength === 0) {
    throw new AppError('invalid_file', '截图文件为空');
  }
  if (file.bytes.byteLength > MAX_CONFIG_SCREENSHOT_BYTES) {
    throw new AppError('invalid_file', '单张自检截图不能超过 2 MB');
  }

  const sheet = target();
  const items = matchConfigRecords(await readRecords(sheet, { ...opts, refresh: true }), req);
  const current = items.find(item => item.recordId === cleanRecordId);
  if (!current) {
    throw new AppError('invalid', '配置总表中未找到本需求的该条配置项');
  }
  if (current.screenshots.length >= MAX_CONFIG_SCREENSHOTS_PER_ROW) {
    throw new AppError('invalid', `单条配置项最多上传 ${MAX_CONFIG_SCREENSHOTS_PER_ROW} 张自检截图`);
  }

  const safeTitle = path.basename(file.fileName.trim() || `screenshot${ext}`);
  const tmpPath = path.join(os.tmpdir(), `flowers-cfg-${randomUUID()}${ext}`);
  let imageUrl: string;
  try {
    await writeFile(tmpPath, file.bytes);
    imageUrl = await callSmartsheet(
      ['images', 'upload', '--docid', sheet.docid, '--file-path', tmpPath],
      opts,
      body => {
        if (isObject(body.error)) return null;
        return typeof body.url === 'string' && body.url.trim() ? body.url.trim() : null;
      },
    );
  } finally {
    await rm(tmpPath, { force: true }).catch(() => {});
  }

  const nextImage: ConfigSheetImage = {
    id: `img_${randomUUID().slice(0, 8)}`,
    title: safeTitle,
    image_url: imageUrl,
  };
  const screenshots = [...current.screenshots, nextImage];
  const payload = {
    ...sheet,
    key_type: 'CELL_VALUE_KEY_TYPE_FIELD_TITLE',
    records: [{ record_id: cleanRecordId, values: { 自检截图: screenshots } }],
  };
  await callRecords(['update', '--json', JSON.stringify(payload)], opts,
    body => Number(body.errcode) === 0 && body.errcode != null ? true : null);
  clearConfigSheetCache();
  return {
    recordId: cleanRecordId,
    image: nextImage,
    screenshots,
    screenshotCount: screenshots.length,
    sheetUrl: configSheetUrl(),
  };
}

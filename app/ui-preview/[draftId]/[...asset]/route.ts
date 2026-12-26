import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { resolveUiPreviewRoot } from '../../../../mcp/ui-store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * UI 草稿产物的唯一出口：`/ui-preview/<draftId>/<asset>`。
 *
 * 与 `/uemaster/<PAN-n>/<stage>.html` 同一条安全口径：草稿是生成的第三方 HTML，
 * 必须关在不透明源里（`sandbox allow-scripts`，不含 `allow-same-origin`），
 * 脚本照跑但读不到本站 cookie / storage / 同源接口。PNG / JSON 只按固定 MIME
 * 返回并带 `nosniff`，不接受任何其他后缀。
 */
const HTML_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:";

const DRAFT_ID_RE = /^[a-z0-9][a-z0-9_-]{2,47}$/;

function unsafe(segment: string): boolean {
  return (
    segment === ''
    || segment === '.'
    || segment === '..'
    || segment.includes('/')
    || segment.includes('\\')
    || segment.includes('\u0000')
    || path.isAbsolute(segment)
  );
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

function missing(): Response {
  return new Response('产物不存在', {
    status: 404,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' },
  });
}

export async function GET(
  _request: Request,
  context: { params: Promise<{ draftId: string; asset: string[] }> },
): Promise<Response> {
  const { draftId: rawDraftId, asset: rawAsset } = await context.params;
  const draftId = decodeSegment(rawDraftId ?? '');
  if (draftId === null || !DRAFT_ID_RE.test(draftId)) return missing();

  const rawSegments = rawAsset ?? [];
  if (rawSegments.length === 0) return missing();
  const assets: string[] = [];
  for (const raw of rawSegments) {
    const decoded = decodeSegment(raw);
    if (decoded === null) return missing();
    assets.push(decoded);
  }

  const root = resolveUiPreviewRoot();
  const file = path.resolve(root, draftId, ...assets);
  const rel = path.relative(root, file);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return missing();

  let size: number;
  try {
    const info = await stat(file);
    if (!info.isFile()) return missing();
    size = info.size;
  } catch {
    return missing();
  }

  const ext = path.extname(file).toLowerCase();
  let headers: Record<string, string>;
  if (ext === '.html') {
    headers = {
      'Content-Security-Policy': HTML_CSP,
      'Content-Type': 'text/html; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
    };
  } else if (ext === '.png') {
    headers = {
      'Content-Type': 'image/png',
      'X-Content-Type-Options': 'nosniff',
    };
  } else if (ext === '.json' && path.basename(file).endsWith('.figma-bundle.json')) {
    // 只放行 Figma 图层包：meta.json / flow-spec.json / delivery.json 含服务器绝对路径与成员名，不对外。
    const safeName = path.basename(file).replace(/["\\\r\n]/g, '_');
    headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': `attachment; filename="${safeName}"`,
    };
  } else {
    return missing();
  }

  const body = Readable.toWeb(createReadStream(file)) as unknown as ReadableStream<Uint8Array>;
  return new Response(body, {
    status: 200,
    headers: { ...headers, 'Content-Length': String(size) },
  });
}

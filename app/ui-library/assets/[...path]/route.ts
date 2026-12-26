import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { resolveUiLibraryAsset } from '../../../../mcp/ui-library';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * 底图库与待确认区的唯一出口：`/ui-library/assets/<library|pending>/...`。
 *
 * 路径解析与白名单在 `mcp/ui-library.ts`（可单测）；这里只按类型给响应头。
 * HTML 与 `/ui-preview` 同一条口径：关进不透明源（`sandbox allow-scripts`，不含
 * `allow-same-origin`），读不到本站 cookie / storage / 同源接口。
 */
const HTML_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:";

function missing(): Response {
  return new Response('文件不存在', {
    status: 404,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' },
  });
}

export async function GET(
  _request: Request,
  context: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  const { path: segments } = await context.params;
  const asset = resolveUiLibraryAsset(segments ?? []);
  if (asset === null) return missing();

  let size: number;
  try {
    size = (await stat(asset.file)).size;
  } catch {
    return missing();
  }

  let headers: Record<string, string>;
  if (asset.type === 'html') {
    headers = { 'Content-Security-Policy': HTML_CSP, 'Content-Type': 'text/html; charset=utf-8' };
  } else if (asset.type === 'png') {
    headers = { 'Content-Type': 'image/png', 'Cache-Control': 'private, max-age=300' };
  } else {
    const batch = segments[1] ?? 'batch';
    const safeName = `${batch}-${path.basename(asset.file)}`.replace(/[^A-Za-z0-9._-]/g, '_');
    headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="${safeName}"`,
    };
  }

  const body = Readable.toWeb(createReadStream(asset.file)) as unknown as ReadableStream<Uint8Array>;
  return new Response(body, {
    status: 200,
    headers: { ...headers, 'X-Content-Type-Options': 'nosniff', 'Content-Length': String(size) },
  });
}

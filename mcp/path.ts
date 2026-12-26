/**
 * `/mcp` 的路径常量，只有一处。
 *
 * 为什么单独一个文件：路由文件（`app/mcp/route.ts`）与设置页都要说这条路径，而
 * 「端点在哪」如果各写一份，改名时一定漏一处——漏的那一处表现是「设置页让你贴
 * `/mcp/`，客户端连上去 404」。这个文件只导出一个字符串，谁 import 它都不会因此
 * 把 MCP SDK 或数据库拖进自己的 bundle（`app/settings/page.tsx` 是这么用的）。
 */
export const MCP_PATH = '/mcp';
export const MCP_TRUTH_PATH = '/mcp/truth';
export const MCP_UI_PATH = '/mcp/ui';

/**
 * 这次请求对应的站点 origin，例如 `https://flowers.example.com`。
 *
 * 与 `app/settings/mcp-endpoint.ts` 同一套判断，但不能 import 它：`tsconfig.mcp.json`
 * 排除了 `app`，所以这份逻辑放在这里供 MCP 侧使用。`FLOWERS_PUBLIC_ORIGIN` 显式配置
 * 优先（反向代理场景下由部署环境拍板），否则按 `x-forwarded-host` / `host` 与
 * `x-forwarded-proto` / 本机回环判断拼出 `${proto}://${host}`。
 */
export function originFromHeaders(headers: Headers): string {
  const configured = process.env.FLOWERS_PUBLIC_ORIGIN?.trim();
  if (configured !== undefined && configured !== '') return configured.replace(/\/+$/, '');

  const host = first(headers.get('x-forwarded-host')) ?? first(headers.get('host')) ?? 'localhost:3000';
  const proto = first(headers.get('x-forwarded-proto')) ?? (isLoopback(host) ? 'http' : 'https');
  return `${proto}://${host}`;
}

/** 逗号串取第一个；空串当没有。 */
function first(raw: string | null): string | null {
  const value = raw?.split(',')[0]?.trim() ?? '';
  return value === '' ? null : value;
}

/** 只看 host 是不是本机回环，用来决定默认 http / https；不参与安全判断。 */
function isLoopback(host: string): boolean {
  const bracketed = /^\[([^\]]+)\]/.exec(host);
  if (bracketed !== null) return bracketed[1] === '::1';
  const name = host.split(':')[0] ?? '';
  return name === 'localhost' || name === '127.0.0.1' || name === '0.0.0.0';
}

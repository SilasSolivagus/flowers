import { z } from 'zod';
import { AppError } from '../src/core/errors.js';
import type { ToolDef } from './tools.js';
import {
  ALLOWED_CATALOG_FILES, readCatalogConfig, readModuleFile, readOverview, readTechMap, searchTruth,
} from './truth-store.js';

function text(label: string) {
  const message = label + '必须是非空文本';
  return z.string({ required_error: message, invalid_type_error: message }).trim().min(1, message);
}

function choice<T extends string>(values: readonly [T, ...T[]]) {
  return z.enum(values, { errorMap: () => ({ message: '可选值为 ' + values.join('、') }) });
}

function integer(label: string) {
  const message = label + '必须是整数';
  return z.number({ invalid_type_error: message }).int(message);
}

const moduleId = text('模块 ID').regex(/^[a-z0-9-]+\.[a-z0-9-]+$/, '模块 ID 应为 域名.模块名，例如 share.share-link');
const domain = text('产品域').optional();
const line = integer('行号').positive('行号必须大于零').optional();
const page = {
  mode: choice(['outline', 'slice']).optional(),
  section: text('章节关键词').optional(),
  startLine: line,
  endLine: line,
};

function tool<S extends z.ZodRawShape>(
  name: string, title: string, purpose: string, shape: S,
  read: (args: z.output<z.ZodObject<S>>) => Promise<string>,
): ToolDef {
  const schema = z.object(shape, { invalid_type_error: '参数必须是对象', required_error: '缺少参数对象' })
    .strict('含有不支持的参数');
  return {
    name, title, description: purpose + '权限：只读。本工具直接返回数据（纯读）。',
    scope: 'read', action: null, inputSchema: schema,
    async call(_identity, args) {
      const parsed = schema.safeParse(args);
      if (!parsed.success) throw new AppError('invalid_input', parsed.error.issues[0]?.message ?? '参数无效');
      return [await read(parsed.data)];
    },
  };
}

export const TRUTH_TOOLS: readonly ToolDef[] = [
  tool('truth_overview', '查看产品事实库总览', '从索引了解产品域和模块。已知产品域时传 domain 筛选模块行。',
    { domain }, readOverview),
  tool('truth_search', '检索产品事实', '按行检索产品文档与技术地图，用空格分隔关键词。默认全部命中，传 any 可匹配任一词。按结果中的文件、章节和行号继续阅读。',
    { query: text('关键词'), scope: choice(['all', 'domains', 'tech-map']).optional(), domain,
      moduleId: moduleId.optional(), match: choice(['all', 'any']).optional(), maxHits: integer('命中数').optional() }, searchTruth),
  tool('truth_read_module', '读取产品模块文档', '按模块 ID 读取 PRD、变更记录或清单。用 outline 定位章节，再用 section 或起止行读取正文，每次最多 250 行。',
    { moduleId, file: choice(['prd', 'changelog', 'manifest']).optional(), ...page }, readModuleFile),
  tool('truth_read_tech_map', '读取技术地图', '省略 target 查看索引和可用文件，再按文件名读取大纲、章节或指定行。',
    { target: text('技术地图文件名').optional(), ...page }, readTechMap),
  tool('truth_read_config', '查询产品配置目录', '省略 file 列出允许读取的配置文件和大小。指定文件查看摘要，用 query 查找配置键或值，用 limit 控制条数。',
    { file: choice(ALLOWED_CATALOG_FILES).optional(), query: text('配置关键词').optional(), limit: integer('条数').optional() }, readCatalogConfig),
];

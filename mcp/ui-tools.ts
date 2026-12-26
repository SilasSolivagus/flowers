import { z } from 'zod';

import { db } from '../src/db/client.js';
import { AppError } from '../src/core/errors.js';
import type { ToolDef } from './tools.js';
import { scopeLabel, type Identity, type Scope } from './tokens.js';
import {
  attachUiDraftToRequirement,
  composeUiFlow,
  composeUiScreen,
  searchUiBaseline,
} from './ui-store.js';

/** 中文 Zod 校验提示：与 truth-tools 同一套写法，默认英文错误不直接漏给 agent。 */
function text(label: string) {
  const message = `${label}必须是非空文本`;
  return z.string({ required_error: message, invalid_type_error: message }).trim().min(1, message);
}

function choice<T extends string>(values: readonly [T, ...T[]]) {
  return z.enum(values, { errorMap: () => ({ message: `可选值为 ${values.join('、')}` }) });
}

function integer(label: string) {
  const message = `${label}必须是整数`;
  return z.number({ invalid_type_error: message }).int(message);
}

const DRAFT_ID_RE = /^[a-z0-9][a-z0-9_-]{2,47}$/;
const SCREEN_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/;

const draftId = text('草稿 ID')
  .regex(DRAFT_ID_RE, '草稿 ID 只能包含小写字母、数字、下划线和连字符，长度 3 到 48 位')
  .optional();
const screenId = text('屏幕 ID')
  .regex(SCREEN_ID_RE, '屏幕 ID 只能包含字母、数字、下划线和连字符，长度 1 到 48 位');

function tool<S extends z.ZodRawShape>(
  name: string,
  title: string,
  purpose: string,
  scope: Scope,
  shape: S,
  run: (identity: Identity, args: z.output<z.ZodObject<S>>) => Promise<unknown>,
): ToolDef {
  const schema = z.object(shape, { invalid_type_error: '参数必须是对象', required_error: '缺少参数对象' })
    .strict('含有不支持的参数');
  const trailer = scope === 'read'
    ? '权限：只读。本工具直接返回数据（纯读）。'
    : `权限：${scopeLabel(scope)}。本工具会写草稿或需求产物。`;
  return {
    name,
    title,
    description: `${purpose}${trailer}`,
    scope,
    action: null,
    inputSchema: schema,
    async call(identity, args) {
      const parsed = schema.safeParse(args);
      if (!parsed.success) throw new AppError('invalid_input', parsed.error.issues[0]?.message ?? '参数无效');
      return [JSON.stringify(await run(identity, parsed.data))];
    },
  };
}

const replaceSchema = z.union([
  text('替换规则'),
  z.object({
    from: text('被替换文本'),
    to: z.string({ invalid_type_error: '替换后文本必须是字符串' }),
  }),
]);

const slotHtmlSchema = z.union([
  text('插槽替换规则'),
  z.object({
    slot: text('插槽选择器'),
    html: z.string({ invalid_type_error: '插槽 HTML 必须是字符串' }),
  }),
]);

const bannerSchema = z.object({
  templateId: text('横幅模板 ID').optional(),
  template: text('横幅模板 ID').optional(),
  tpl: text('横幅模板 ID').optional(),
  text: text('横幅文案'),
  action: text('横幅动作文案').optional(),
});

const toastSchema = z.object({
  templateId: text('轻提示模板 ID').optional(),
  template: text('轻提示模板 ID').optional(),
  tpl: text('轻提示模板 ID').optional(),
  text: text('轻提示文案'),
});

const overlaySchema = z.object({
  templateId: text('弹窗模板 ID').optional(),
  template: text('弹窗模板 ID').optional(),
  tpl: text('弹窗模板 ID').optional(),
  title: text('弹窗标题'),
  body: text('弹窗正文'),
  buttons: z.union([
    text('弹窗按钮文案'),
    z.array(text('弹窗按钮文案')).min(1, '至少一个按钮'),
  ]).optional(),
  danger: z.boolean({ invalid_type_error: 'danger 只能是 true 或 false' }).optional(),
});

const transitionSchema = z.object({
  from: screenId,
  to: screenId.optional(),
  action: choice(['goto', 'back', 'reset']),
  selector: text('选择器').optional(),
  compId: text('组件 ID').optional(),
  text: text('匹配文本').optional(),
}).refine((t) => t.action !== 'goto' || t.to !== undefined, { message: 'goto 跳转必须填写 to' })
  .refine((t) => t.selector !== undefined || t.compId !== undefined || t.text !== undefined, {
    message: '每条跳转至少给 selector、compId、text 之一',
  });

export function createUiTools(origin = ''): readonly ToolDef[] {
  return [
    tool(
      'ui_search_baseline',
      '检索 UI 底图库',
      '检索 UI 底图库场景与提示模板，返回紧凑 JSON（绝不返回 PNG Base64），每个场景附 gallery_url 与 slots。'
        + 'query 匹配 id、label、route、page_name 与组件；留空或传 * 时按 end 返回前 limit 条，limit 默认 12、最大 30。',
      'read',
      {
        query: z.string({ invalid_type_error: '关键词必须是字符串' }).trim().max(120, '关键词最多 120 个字符').optional(),
        end: choice(['desktop', 'mobile-h5', 'app-native', 'miniapp', 'admin', 'sites', 'tv']).optional(),
        tier: choice(['L1', 'L2', 'L3', 'L4']).optional(),
        limit: integer('条数').min(1, '条数至少是 1').max(30, '条数最多 30').optional(),
      },
      async (_identity, args) => searchUiBaseline({ ...args, origin }),
    ),
    tool(
      'ui_compose_screen',
      '生成 UI 屏幕草稿',
      '基于底图库场景生成一个屏幕草稿，产出 HTML、2x PNG 与可选 Figma bundle；复用同一 draftId 可追加多个屏幕。'
        + '用法：先 ui_search_baseline 拿 sceneId 与 TPL 模板 ID；新增提示只能用 banner、toast、overlay 绑定标准模板，'
        + '改文案用 replaces，危险操作 overlay.danger=true 且主按钮写具体动作。'
        + '返回的 interactiveTargets 列出本屏可点元素与 selector，供 ui_compose_flow 绑定跳转。'
        + '返回紧凑 JSON 与完整的预览和下载 URL，不返回任何图片 Base64。草稿只有创建者能继续写。',
      'write',
      {
        draftId,
        screenId,
        sceneId: text('场景 ID'),
        label: text('屏幕标签').optional(),
        replaces: z.array(replaceSchema).optional(),
        slotHtml: z.array(slotHtmlSchema).optional(),
        banner: bannerSchema.optional(),
        toast: toastSchema.optional(),
        overlay: overlaySchema.optional(),
        exportFigma: z.boolean({ invalid_type_error: 'exportFigma 只能是 true 或 false' }).optional(),
        skipScreenshot: z.boolean({ invalid_type_error: 'skipScreenshot 只能是 true 或 false' }).optional(),
      },
      async (identity, args) => composeUiScreen(identity, origin, args),
    ),
    tool(
      'ui_compose_flow',
      '拼装 UI 可点击流程',
      '把同一草稿内已生成的多个屏幕拼成流程页 flow.html，返回流程预览 URL。'
        + 'screens 引用已生成的 screenId；transitions 每条写 from、action，goto 必填 to，back 返回上一屏，reset 回到初始屏；'
        + '定位优先用 interactiveTargets 里的 selector 或 compId，其次用按钮可见文字 text。'
        + '默认不绑需求，确认满意后再用 ui_attach_requirement 挂单。',
      'write',
      {
        draftId,
        title: text('流程标题').optional(),
        initialScreenId: screenId,
        screens: z.array(z.union([
          screenId,
          z.object({ id: screenId, label: text('屏幕标签').optional() }),
        ])).min(1, '至少引用一个屏幕').max(20, '一次最多 20 个屏幕'),
        transitions: z.array(transitionSchema).optional(),
      },
      async (identity, args) => composeUiFlow(identity, origin, args),
    ),
    tool(
      'ui_attach_requirement',
      '把 UI 草稿挂到需求',
      '把草稿内的 HTML（默认 flow.html）作为评审材料挂到需求并生成版本化产物，同时把草稿标记为 pinned。'
        + 'requirement 兼容需求 UUID、PAN-123 或纯数字编号 123；返回产物 URL 与预览 URL。',
      'write',
      {
        draftId,
        requirement: z.union([
          text('需求编号'),
          z.number({ invalid_type_error: '需求编号必须是文本或数字' }).int('需求编号必须是整数'),
        ], { invalid_type_error: '需求编号必须是 UUID、PAN-123 或纯数字编号' }),
        target: text('目标 HTML 文件').optional(),
        stage: choice(['evaluate', 'review', 'inspect']).optional(),
      },
      async (identity, args) => attachUiDraftToRequirement(db, identity, origin, args),
    ),
  ];
}

export const UI_TOOLS = createUiTools('');

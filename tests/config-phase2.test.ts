import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { evaluateAlerts, type Snapshot } from '../src/core/alerts/rules.js';
import { messageOf } from '../src/core/notify/wecom.js';
import {
  clearConfigSheetCache, MAX_CONFIG_SCREENSHOT_BYTES, uploadConfigScreenshotInSheet,
} from '../src/core/sheet/config-sheet.js';
import { renderReleaseConfigBrief } from '../src/core/notify/release-config-brief.js';
import { SERVICES } from '../mcp/services.js';
import { runTool, toolByName } from '../mcp/tools.js';
import type { Identity } from '../mcp/tokens.js';
import { db } from '../src/db/client.js';

const url = 'https://example.com/config';
const healthy: Snapshot = {
  samples: {}, personalFailedRecent: 0, queueBacklog: 0, stuck: { dev: 0, review: 0, queue: 0 },
  inboxOverdue: 0, lateReleases: 0, untestedNearRelease: 0, unboundMembers: 0, duplicateTitles: 0,
  groupFailedRecent: 0, sheetFailed: 0, cronAgeMinutes: {}, wecomAuthorized: true, gateEdge: 302, gateUpstream: 401,
};
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('发版前的配置告警', () => {
  it('兼容旧快照，并只在有待自检需求时提醒', () => {
    vi.stubEnv('FLOWERS_CONFIG_SHEET_URL', url);
    expect(evaluateAlerts(healthy)).toEqual([]);
    expect(evaluateAlerts({ ...healthy, unverifiedConfigNearRelease: 0 })).toEqual([]);
    expect(evaluateAlerts({ ...healthy, unverifiedConfigNearRelease: 2,
      samples: { unverified_config_near_release: ['PAN-1 甲'] } })).toEqual([{
      key: 'unverified_config_near_release', level: 'p2', title: '临近发版存在未自检配置',
      detail: '距发版不足 2 天，有 2 条需求标注了后台配置但尚未完成预发自检。',
      samples: ['PAN-1 甲'], link: '/?state=test',
      nextStep: `请负责人先在《产品业务配置与上线自检清单》核对正式内容并贴图，再于 Flowers 逐项确认通过：${url}`,
    }]);
  });
});

describe('提测当天的配置提醒', () => {
  const meta = { type: 'requirement.auto_test', actor: 'system', at: '', timeText: () => '12-11 09:00', richColor: false };
  it.each([
    ['pending', '该需求涉及后台配置，请先在《产品业务配置与上线自检清单》补齐正式内容并完成预发自检，全部勾选通过后再交测。'],
    [null, '请确认是否涉及后台配置；涉及请登记配置总表并完成预发自检，无配置请在 Flowers 标为「无配置」。'],
  ])('%s 时附上自检说明与直达链接', (configCheck, reminder) => {
    vi.stubEnv('FLOWERS_CONFIG_SHEET_URL', url);
    const msg = messageOf('PAN-1', '进入测试中', { ...meta, configCheck });
    expect(msg).toContain(reminder);
    expect(msg).toContain(`[打开配置总表](${url})`);
    expect(msg).not.toContain('<font');
  });
  it.each(['passed', 'none'])('%s 保留原文，其他事件也保留原文', configCheck => {
    const original = messageOf('PAN-1', '正文', meta);
    expect(messageOf('PAN-1', '正文', { ...meta, configCheck })).toBe(original);
    expect(messageOf('PAN-1', '正文', { ...meta, type: 'requirement.auto_dev', configCheck: 'pending' })).toBe(original);
  });
});

describe('配置 MCP 工具', () => {
  const requirementId = '00000000-0000-4000-8000-000000000001';
  const actor: Identity = { tokenId: 't', memberId: 'm', member: '甲', scope: 'write' };
  const mode = toolByName('requirement_config_mode')!;
  const items = toolByName('requirement_config_items')!;
  const verify = toolByName('requirement_config_verify')!;
  const uploadShot = toolByName('requirement_config_upload_screenshot')!;
  const item = { recordId: 'r1', item: '文案', requirement: 'PAN-1', platforms: ['H5'], location: '首页',
    content: '欢迎', status: '待配置', remark: '', passed: false, screenshots: [] };
  const instruction = '必须将上述待自检项逐条展示给用户本人勾选确认，仅在用户明确勾选后，再将用户勾选的 recordIds 传入 requirement_config_verify；严禁 Agent 代用户自行勾选通过。';
  it('校验权限、需求 ID、模式、刷新选项及勾选列表', async () => {
    expect([mode.scope, items.scope, verify.scope]).toEqual(['write', 'read', 'write']);
    for (const def of [mode, items, verify]) {
      expect(def.action).toBeNull();
      expect(def.inputSchema.safeParse({ requirementId: 'PAN-1', mode: 'pending', recordIds: ['a'] }).success).toBe(false);
    }
    expect(mode.inputSchema.safeParse({ requirementId, mode: 'passed' }).success).toBe(false);
    expect(items.inputSchema.safeParse({ requirementId, refresh: 'yes' }).success).toBe(false);
    for (const recordIds of [[], [' '], [7]]) {
      expect(verify.inputSchema.safeParse({ requirementId, recordIds }).success).toBe(false);
    }
    const spy = vi.spyOn(SERVICES, 'verifyConfigItems');
    expect((await runTool(verify, { ...actor, scope: 'read' }, { requirementId, recordIds: ['r1'] })).isError).toBe(true);
    expect(spy).not.toHaveBeenCalled();
  });
  it('只读清单列出全部字段并要求本人逐项确认', async () => {
    const spy = vi.spyOn(SERVICES, 'getConfigChecklist').mockResolvedValue({
      requirementId, title: '首页', number: 1, configCheck: 'pending', sheetUrl: url,
      items: [item], pendingItems: [item], passedItems: [],
    });
    const [body] = await items.call({ ...actor, scope: 'read' }, { requirementId, refresh: true });
    expect(spy).toHaveBeenCalledWith(db, actor.member, { requirementId, refresh: true });
    for (const value of ['r1', '文案', 'H5', '首页', '欢迎', '待配置', '自检截图：未上传']) expect(body).toContain(value);
    expect(items.description).toContain(instruction);
    expect(body?.endsWith(instruction)).toBe(true);
  });
  it('模式与逐项确认使用 token 身份，只传用户选择的记录', async () => {
    const setMode = vi.spyOn(SERVICES, 'setConfigMode').mockResolvedValue({ configCheck: 'none' });
    expect(await mode.call(actor, { requirementId, mode: 'none' })).toEqual(['业务配置：无配置']);
    expect(setMode).toHaveBeenCalledWith(db, actor.member, { requirementId, mode: 'none' });
    const spy = vi.spyOn(SERVICES, 'verifyConfigItems');
    for (const allPassed of [false, true]) {
      spy.mockResolvedValue({ configCheck: allPassed ? 'passed' : 'pending', updatedCount: 1, totalCount: 2,
        remainingItems: allPassed ? [] : [item], allPassed, sheetUrl: url });
      const [body] = await verify.call(actor, { requirementId, recordIds: [' r2 '] });
      expect(spy).toHaveBeenCalledWith(db, actor.member, { requirementId, recordIds: ['r2'] });
      expect(body).toContain('已同步企微总表 1 条，操作人：甲');
      expect(body).toContain(allPassed ? '预发已通过' : '待自检');
      expect(body?.includes('recordId：r1')).toBe(!allPassed);
    }
  });

  it('MCP 上传自检截图校验权限、base64 并委托领域服务', async () => {
    expect(uploadShot.scope).toBe('write');
    const spy = vi.spyOn(SERVICES, 'uploadConfigScreenshot').mockResolvedValue({
      recordId: 'r1',
      image: { id: 'img_1', title: 'check.png', image_url: 'https://p.qpic.cn/pic/1' },
      screenshots: [{ id: 'img_1', title: 'check.png', image_url: 'https://p.qpic.cn/pic/1' }],
      screenshotCount: 1,
      sheetUrl: url,
    });
    expect((await runTool(uploadShot, { ...actor, scope: 'read' }, {
      requirementId, recordId: 'r1', fileName: 'check.png', contentBase64: 'AQID',
    })).isError).toBe(true);
    expect(spy).not.toHaveBeenCalled();

    const ok = await runTool(uploadShot, actor, {
      requirementId, recordId: 'r1', fileName: 'check.png',
      contentBase64: 'data:image/png;base64,AQID',
    });
    expect(ok.isError).toBeFalsy();
    expect(spy).toHaveBeenCalledWith(db, actor.member, expect.objectContaining({
      requirementId, recordId: 'r1', fileName: 'check.png', mimeType: 'image/png',
    }));
  });
});

describe('自检截图直传企微总表', () => {
  afterEach(() => { clearConfigSheetCache(); });

  it('上传临时图链、保留原截图追加写入并清理临时文件', async () => {
    let seenTmpPath = '';
    let updatedPayload: Record<string, unknown> | null = null;
    const run = vi.fn(async (_bin: string, argv: string[]) => {
      if (argv[0] === 'smartsheet' && argv[1] === 'records' && argv[2] === 'list') {
        return {
          exitCode: 0, timedOut: false, spawnError: null, stderr: '',
          stdout: JSON.stringify({
            errcode: 0, has_more: false,
            records: [{
              record_id: 'r1',
              values: {
                所属需求: 'PAN-42 测试需求',
                配置项: '套餐规格',
                适用端: ['苹果'],
                配置位置: '后台',
                具体配置内容: '1年仓储',
                自检状态: '待预发自检',
                自检截图: [{ id: 'old_1', title: 'old.png', image_url: 'https://p.qpic.cn/old' }],
              },
            }],
          }),
        };
      }
      if (argv[0] === 'smartsheet' && argv[1] === 'images' && argv[2] === 'upload') {
        const idx = argv.indexOf('--file-path');
        seenTmpPath = argv[idx + 1] ?? '';
        expect(existsSync(seenTmpPath)).toBe(true);
        return {
          exitCode: 0, timedOut: false, spawnError: null, stderr: '',
          stdout: JSON.stringify({ url: 'https://p.qpic.cn/new-shot' }),
        };
      }
      if (argv[0] === 'smartsheet' && argv[1] === 'records' && argv[2] === 'update') {
        const idx = argv.indexOf('--json');
        updatedPayload = JSON.parse(argv[idx + 1] ?? '{}');
        return {
          exitCode: 0, timedOut: false, spawnError: null, stderr: '',
          stdout: JSON.stringify({ errcode: 0 }),
        };
      }
      throw new Error(`unexpected argv: ${argv.join(' ')}`);
    });

    const result = await uploadConfigScreenshotInSheet(
      { number: 42, title: '测试需求' },
      'r1',
      { fileName: 'pre-ok.png', bytes: new Uint8Array([1, 2, 3, 4]), mimeType: 'image/png' },
      { bin: 'wecom-cli', run },
    );

    expect(result.screenshotCount).toBe(2);
    expect(result.image.image_url).toBe('https://p.qpic.cn/new-shot');
    expect(existsSync(seenTmpPath)).toBe(false);
    const records = (updatedPayload as { records?: Array<{ values: Record<string, unknown[]> }> } | null)?.records;
    expect(records?.[0]?.values['自检截图']).toHaveLength(2);
  });

  it('拒绝非法格式与超过 2MB 的截图', async () => {
    const noop = vi.fn();
    await expect(uploadConfigScreenshotInSheet(
      { number: 42, title: '测试需求' }, 'r1',
      { fileName: 'doc.pdf', bytes: new Uint8Array([1, 2]) }, { bin: 'wecom-cli', run: noop },
    )).rejects.toThrow('png / jpg / jpeg / webp');
    await expect(uploadConfigScreenshotInSheet(
      { number: 42, title: '测试需求' }, 'r1',
      { fileName: 'big.png', bytes: new Uint8Array(MAX_CONFIG_SCREENSHOT_BYTES + 1) }, { bin: 'wecom-cli', run: noop },
    )).rejects.toThrow('2 MB');
    expect(noop).not.toHaveBeenCalled();
  });
});

describe('发版前 T-1 业务配置简报（Leader 群）', () => {
  it('空版本（无任何有效需求）返回 null', () => {
    expect(renderReleaseConfigBrief({
      releaseId: 'rel-1', releaseName: 'v3.10', releaseDate: '2026-12-12', pending: [], passed: [], none: [], unmarked: [],
    }, url)).toBeNull();
  });

  it('全部标为无配置时输出极简绿灯卡片并附配置总表链接（不@人）', () => {
    const md = renderReleaseConfigBrief({
      releaseId: 'rel-1', releaseName: 'v3.10', releaseDate: '2026-12-12', pending: [], passed: [],
      none: [{ number: 15, title: '弹窗优化', owner: '吕正豪', configCheck: 'none' }],
    }, url);
    expect(md).toContain('<font color="info">业务配置已就绪</font>');
    expect(md).toContain(`**[v3.10 发版前业务配置确认：本期无后台配置](${url})**`);
    expect(md).toContain('共 1 项需求均已标为「无配置」，可正常发版');
    expect(md).not.toContain('<@');
  });

  it('全通过时输出极简绿灯卡片（不@人）', () => {
    const md = renderReleaseConfigBrief({
      releaseId: 'rel-1', releaseName: 'v3.10', releaseDate: '2026-12-12', pending: [],
      passed: [{ number: 12, title: '权益套餐', owner: '赵越', configCheck: 'passed' }],
      none: [{ number: 15, title: '弹窗优化', owner: '吕正豪', configCheck: 'none' }],
    }, url);
    expect(md).toContain('<font color="info">业务配置已就绪</font>');
    expect(md).toContain(`**[v3.10 发版前业务配置自检已全部通过](${url})**`);
    expect(md).toContain('共 1 项涉及业务配置的需求已完成预发核对，另 1 项已标无配置');
    expect(md).not.toContain('<@');
    expect(md).not.toContain('---');
  });

  it('存在待自检或未标记项时输出橙字极简卡并内联 @ 负责人', () => {
    const md = renderReleaseConfigBrief({
      releaseId: 'rel-1', releaseName: 'v3.10', releaseDate: '2026-12-12',
      pending: [{ number: 18, title: '积分商城', owner: '吕正豪', ownerWecomUserId: 'uid_lzh', configCheck: 'pending' }],
      unmarked: [{ number: 19, title: '分享直链', owner: '赵越', ownerWecomUserId: 'uid_zy', configCheck: 'unmarked' }],
      passed: [{ number: 12, title: '权益套餐', owner: '赵越', configCheck: 'passed' }],
      none: [{ number: 15, title: '弹窗优化', owner: '吕正豪', configCheck: 'none' }],
    }, url);
    expect(md).toContain('<font color="warning">业务配置待确认/自检</font>');
    expect(md).toContain(`**[v3.10 发版前尚有 2 项待处理 · 打开业务配置自检总表](${url})**`);
    expect(md).toContain('> PAN-18 积分商城 · 待预发自检 · 吕正豪 <@uid_lzh>');
    expect(md).toContain('> PAN-19 分享直链 · 未标是否涉及配置 · 赵越 <@uid_zy>');
    expect(md).toContain('> 已确认：已通过 1 项 / 无配置 1 项');
  });
});

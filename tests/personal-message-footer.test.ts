import { describe, expect, it } from 'vitest';

import { messageOf } from '../src/core/notify/wecom.js';
import { eventTimeText } from '../src/core/notify/group.js';
import { knownTypes } from '../src/core/notify/classes.js';
import { sentenceOf } from '../src/core/read/notify.js';

/**
 * 私聊消息的末行与文案规范（2026-11-11 / 2026-12-09）。
 *
 * 1. 任何已登记事件类型都不允许回退到无信息量的「有新的流转」。
 * 2. 原生企微单聊/群 webhook 保留灰字落款 + 引用正文 + 需求直达链接；第三方桥接 webhook 剥 `<font>`。
 */
describe('私聊消息：谁 · 什么时候 + 排版规范', () => {
  it('带 actor 与时间（上海，MM-DD HH:mm），默认保留灰字落款与引用正文', () => {
    const content = messageOf('PAN-751「企业认证」', '被搁置：整体暂停', {
      actor: '李嘉', at: '2026-11-11T01:45:00.000Z', timeText: eventTimeText,
      url: 'https://flower.dirctable.com/?open=req-751',
    });
    expect(content).toContain('**[PAN-751「企业认证」](https://flower.dirctable.com/?open=req-751)**');
    expect(content).toContain('> 被搁置：整体暂停。');
    expect(content).toContain('<font color="comment">李嘉 · 11-11 09:45</font>');
  });

  it('richColor=false（第三方群桥）时剥掉 <font> 标签', () => {
    const content = messageOf('PAN-751「企业认证」', '被搁置：整体暂停', {
      actor: '李嘉', at: '2026-11-11T01:45:00.000Z', timeText: eventTimeText,
      richColor: false,
    });
    expect(content).not.toContain('<font');
    expect(content).toContain('李嘉 · 11-11 09:45');
  });

  it('批量脚本写的 actor=system → 显示「系统」', () => {
    const content = messageOf('PAN-751', '被搁置：x', {
      actor: 'system', at: '2026-11-11T01:45:00.000Z', timeText: eventTimeText,
    });
    expect(content).toContain('系统 · 11-11 09:45');
    expect(content).not.toContain('system ·');
  });

  it('不给 meta 时保持两行（老调用不受影响）', () => {
    expect(messageOf('PAN-1', '一句')).toBe('**PAN-1**\n一句。');
  });
});

describe('sentenceOf：全量事件覆盖，禁止回退到「有新的流转」', () => {
  const MEMBER_ONLY = new Set(['member.wecom_unlinked', 'clock.tick_skipped', 'mirror.stale']);

  it('EVENT_CLASS 中每一个非成员级事件都有明确中文句，不落入 default 兜底', () => {
    for (const type of knownTypes()) {
      if (MEMBER_ONLY.has(type)) continue;
      const line = sentenceOf(type, {});
      expect(line, `事件 ${type} 掉进了兜底句`).not.toBe('有新的流转');
      expect(line.length).toBeGreaterThan(0);
    }
  });

  it('requirement.scheduled 与 requirement.auto_dev 说清日期与状态', () => {
    expect(sentenceOf('requirement.scheduled', {
      commitTestAt: '2026-12-15', commitDueAt: '2026-12-15',
    })).toBe('排进版本进入待开发，提测 2026-12-15 · 承诺 2026-12-15，留意开工');
    expect(sentenceOf('requirement.auto_dev', { from: 'ready', to: 'dev' }))
      .toBe('到开工日自动进入开发中，跟研发进度');
  });
});

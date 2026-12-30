import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';

import { db, pool } from '../src/db/client.js';
import { createRequirement } from '../src/core/requirements/create.js';
import { expediteRequirement } from '../src/core/requirements/expedite.js';
import { startDevRequirement } from '../src/core/requirements/start-dev.js';
import { startTestRequirement } from '../src/core/requirements/start-test.js';
import { launchRequirement } from '../src/core/requirements/launch.js';
import { tick } from '../src/core/clock/tick.js';
import { getRequirementDetail } from '../src/core/read/detail.js';
import { memberByName } from '../src/core/auth/members.js';
import { resetDb, seedPeople } from './helpers/db.js';
import { BRIEF } from './helpers/brief.js';

async function createInState(
  state: 'inbox' | 'design' | 'queue' | 'ready',
  owner = '吕品',
): Promise<string> {
  const r = await createRequirement(db, owner, { title: '360渠道兼容', requester: '渠道' });
  if (state !== 'inbox') {
    await db.execute(sql`update requirements set state = ${state}, state_entered_at = now() where id = ${r.id}`);
  }
  return r.id;
}

beforeEach(async () => { await resetDb(); await seedPeople(); });
afterAll(async () => { await pool.end(); });

describe('免迭代直通（expedite）与非迭代流转（adhoc）', () => {
  it('收集 / 待设计直通：普通 PM 被拒，条线负责人与超管可放行', async () => {
    const inboxId = await createInState('inbox', '吕品');
    await expect(expediteRequirement(db, '吕品', { requirementId: inboxId, reason: '临时插单' }))
      .rejects.toMatchObject({ code: 'forbidden' });

    // 功能线负责人吕正豪放行吕品名下卡片
    const got = await expediteRequirement(db, '吕正豪', {
      requirementId: inboxId,
      reason: '360 渠道临时插单，不进 12-15 迭代',
      commitDueAt: '2026-12-20',
    });
    expect(got).toEqual({ from: 'inbox', state: 'ready', deliveryMode: 'adhoc' });

    const row = await db.execute<{ state: string; delivery_mode: string; release_id: string | null }>(sql`
      select state, delivery_mode, release_id from requirements where id = ${inboxId}`);
    expect(row.rows[0]).toEqual({ state: 'ready', delivery_mode: 'adhoc', release_id: null });

    // 待设计态：超管房超也可放行
    const designId = await createInState('design', '王妍');
    await expect(expediteRequirement(db, '王妍', { requirementId: designId, reason: '急单' }))
      .rejects.toMatchObject({ code: 'forbidden' });
    await expect(expediteRequirement(db, '房超', { requirementId: designId, reason: '超管批准直通' }))
      .resolves.toEqual({ from: 'design', state: 'ready', deliveryMode: 'adhoc' });
  });

  it('待排期直通：已过评审允许负责人本人走免迭代排期', async () => {
    const queueId = await createInState('queue', '吕品');
    const got = await expediteRequirement(db, '吕品', { requirementId: queueId, reason: '独立小包发版' });
    expect(got).toEqual({ from: 'queue', state: 'ready', deliveryMode: 'adhoc' });
  });

  it('不写原因 → missing_reason', async () => {
    const queueId = await createInState('queue', '吕品');
    await expect(expediteRequirement(db, '吕品', { requirementId: queueId, reason: '   ' }))
      .rejects.toMatchObject({ code: 'missing_reason' });
  });

  it('非迭代全链路：直通 → 开始开发 → 确认上线，且时钟 tick 不误报缺版本', async () => {
    const id = await createInState('inbox', '吕品');
    await expediteRequirement(db, '吕正豪', { requirementId: id, reason: '临时插入' });

    // 时钟不干涉 adhoc 需求，也不产生 skipped 告警
    const t1 = await tick(db, new Date('2026-12-15T10:00:00+08:00'));
    expect(t1.moved).toEqual([]);
    expect(t1.skipped).toEqual([]);

    // 负责人手动开始开发
    const dev = await startDevRequirement(db, '吕品', { requirementId: id });
    expect(dev).toEqual({ state: 'dev' });

    // 负责人手动开始测试
    const test = await startTestRequirement(db, '吕品', { requirementId: id });
    expect(test).toEqual({ state: 'test' });

    // 负责人手动确认上线
    const live = await launchRequirement(db, '吕品', { requirementId: id, reason: '已发布 360 渠道包' });
    expect(live).toEqual({ from: 'test', state: 'live' });
  });

  it('标准迭代（release）的待开发与开发中需求不能调 startDev / startTest', async () => {
    const r = await createRequirement(db, '吕品', { ...BRIEF, title: '标准迭代', type: 'feature', requester: 'x' });
    await db.execute(sql`update requirements set state = 'ready', delivery_mode = 'release' where id = ${r.id}`);
    await expect(startDevRequirement(db, '吕品', { requirementId: r.id }))
      .rejects.toMatchObject({ code: 'illegal_transition' });

    await db.execute(sql`update requirements set state = 'dev', delivery_mode = 'release' where id = ${r.id}`);
    await expect(startTestRequirement(db, '吕品', { requirementId: r.id }))
      .rejects.toMatchObject({ code: 'illegal_transition' });
  });

  it('读模型动作可见性：PM 在收集看不到免迭代直通，在非迭代待开发/开发中看得到开始开发/开始测试', async () => {
    const id = await createInState('inbox', '吕品');
    const pm = await memberByName(db, '吕品');
    const lead = await memberByName(db, '吕正豪');

    const inboxPm = await getRequirementDetail(id, pm);
    expect(inboxPm!.actions).not.toContain('expedite');

    const inboxLead = await getRequirementDetail(id, lead);
    expect(inboxLead!.actions).toContain('expedite');

    await expediteRequirement(db, '吕正豪', { requirementId: id, reason: '直通' });
    const readyPm = await getRequirementDetail(id, pm);
    expect(readyPm!.actions).toContain('startDev');

    await startDevRequirement(db, '吕品', { requirementId: id });
    const devPm = await getRequirementDetail(id, pm);
    expect(devPm!.actions).toContain('startTest');
  });
});

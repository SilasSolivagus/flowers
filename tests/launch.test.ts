import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';

import { db, pool } from '../src/db/client.js';
import { createRequirement } from '../src/core/requirements/create.js';
import { launchRequirement } from '../src/core/requirements/launch.js';
import { setConfigMode } from '../src/core/requirements/config-check.js';
import { resetDb, seedPeople } from './helpers/db.js';
import { BRIEF } from './helpers/brief.js';

async function inState(state: 'dev' | 'test' | 'ready' | 'live', owner = '吕品'): Promise<string> {
  const r = await createRequirement(db, owner, { ...BRIEF, title: '权益调整', type: 'feature', requester: '运营' });
  await db.execute(sql`update requirements set state = ${state}, state_entered_at = now() where id = ${r.id}`);
  return r.id;
}

beforeEach(async () => { await resetDb(); await seedPeople(); });
afterAll(async () => { await pool.end(); });

describe('手动确认上线（launch）', () => {
  it('开发中 → 已上线，未传说明时记默认原因并写 requirement.launched', async () => {
    const id = await inState('dev', '王妍');
    const got = await launchRequirement(db, '王妍', { requirementId: id });
    expect(got).toEqual({ from: 'dev', state: 'live' });

    const row = await db.execute<{ state: string }>(sql`select state from requirements where id = ${id}`);
    expect(row.rows[0]!.state).toBe('live');

    const events = await db.execute<{ payload: string }>(sql`
      select payload from events where requirement_id = ${id} and type = 'requirement.launched'`);
    expect(JSON.parse(events.rows[0]!.payload)).toMatchObject({
      from: 'dev',
      to: 'live',
      reason: '手动确认上线',
    });
  });

  it('待预发自检阻止上线，标为无配置后可以上线', async () => {
    const requirementId = await inState('test');
    await setConfigMode(db, '吕品', { requirementId, mode: 'pending' });
    await expect(launchRequirement(db, '吕品', { requirementId }))
      .rejects.toMatchObject({ code: 'config_check_pending' });
    await setConfigMode(db, '吕品', { requirementId, mode: 'none' });
    await expect(launchRequirement(db, '吕品', { requirementId }))
      .resolves.toEqual({ from: 'test', state: 'live' });
  });

  it('测试中 → 已上线，记录自定义说明', async () => {
    const id = await inState('test', '吕品');
    const got = await launchRequirement(db, '吕品', { requirementId: id, reason: '提前灰度放量' });
    expect(got).toEqual({ from: 'test', state: 'live' });

    const events = await db.execute<{ payload: string }>(sql`
      select payload from events where requirement_id = ${id} and type = 'requirement.launched'`);
    expect(JSON.parse(events.rows[0]!.payload).reason).toBe('提前灰度放量');
  });

  it('条线负责人与超管均可替本线/全线确认上线；无关 PM 被拒', async () => {
    const id1 = await inState('dev', '吕品');
    await expect(launchRequirement(db, '王妍', { requirementId: id1 }))
      .rejects.toMatchObject({ code: 'forbidden' });

    // 吕品归功能线，功能线负责人吕正豪可操作
    await expect(launchRequirement(db, '吕正豪', { requirementId: id1 }))
      .resolves.toEqual({ from: 'dev', state: 'live' });

    // 超管房超可操作任意条线
    const id2 = await inState('dev', '王妍');
    await expect(launchRequirement(db, '房超', { requirementId: id2 }))
      .resolves.toEqual({ from: 'dev', state: 'live' });
  });

  it('收集 / 待开发 / 已上线均不能执行确认上线 → illegal_transition', async () => {
    const inbox = await createRequirement(db, '吕品', { ...BRIEF, title: 'inbox', type: 'feature', requester: 'x' });
    await expect(launchRequirement(db, '吕品', { requirementId: inbox.id }))
      .rejects.toMatchObject({ code: 'illegal_transition' });

    const readyId = await inState('ready', '吕品');
    await expect(launchRequirement(db, '吕品', { requirementId: readyId }))
      .rejects.toMatchObject({ code: 'illegal_transition' });

    const liveId = await inState('live', '吕品');
    await expect(launchRequirement(db, '吕品', { requirementId: liveId }))
      .rejects.toMatchObject({ code: 'illegal_transition' });
  });
});

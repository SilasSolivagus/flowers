import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';

import { db, pool } from '../src/db/client.js';
import { createRequirement } from '../src/core/requirements/create.js';
import { unscheduleRequirement } from '../src/core/requirements/unschedule.js';
import { createRelease } from '../src/core/releases/manage.js';
import { resetDb, seedPeople } from './helpers/db.js';
import { BRIEF } from './helpers/brief.js';

async function inState(state: 'ready' | 'dev' | 'test', owner = '吕品'): Promise<string> {
  const rel = await createRelease(db, '房超', {
    name: `20261215-${state}`,
    windowStart: '2026-12-01',
    releaseDate: '2026-12-15',
  });
  const r = await createRequirement(db, owner, { ...BRIEF, title: `直链升级-${state}`, type: 'feature', requester: 'x' });
  await db.execute(sql`
    update requirements
       set state = ${state},
           state_entered_at = now(),
           release_id = ${rel.id},
           commit_test_at = '2026-12-10T00:00:00.000Z',
           commit_due_at = '2026-12-15T00:00:00.000Z',
           prd_url = 'https://doc.example/prd-817'
     where id = ${r.id}`);
  return r.id;
}

beforeEach(async () => { await resetDb(); await seedPeople(); });
afterAll(async () => { await pool.end(); });

describe('移出版本（unschedule）', () => {
  it.each(['ready', 'dev', 'test'] as const)('%s → queue：清空版本与排期日、保留 PRD、写事件', async (fromState) => {
    const id = await inState(fromState);
    const res = await unscheduleRequirement(db, '吕品', { requirementId: id, reason: '延期改跟 20261229' });
    expect(res).toEqual({ state: 'queue' });

    const row = await db.execute<{
      state: string; release_id: string | null; commit_test_at: string | null;
      commit_due_at: string | null; prd_url: string | null;
    }>(sql`select state, release_id, commit_test_at, commit_due_at, prd_url from requirements where id = ${id}`);
    expect(row.rows[0]).toEqual({
      state: 'queue',
      release_id: null,
      commit_test_at: null,
      commit_due_at: null,
      prd_url: 'https://doc.example/prd-817',
    });

    const events = await db.execute<{ payload: string }>(sql`
      select payload from events where requirement_id = ${id} and type = 'requirement.unscheduled'`);
    const payload = JSON.parse(events.rows[0]!.payload);
    expect(payload.from).toBe(fromState);
    expect(payload.to).toBe('queue');
    expect(payload.reason).toBe('延期改跟 20261229');
    expect(payload.release).toBe(`20261215-${fromState}`);
  });

  it('不写原因 → missing_reason', async () => {
    const id = await inState('test');
    await expect(unscheduleRequirement(db, '吕品', { requirementId: id, reason: '  ' }))
      .rejects.toMatchObject({ code: 'missing_reason' });
  });

  it('非负责人且非条线负责人不能移出 → forbidden', async () => {
    const id = await inState('dev', '吕品');
    await expect(unscheduleRequirement(db, '王妍', { requirementId: id, reason: 'x' }))
      .rejects.toMatchObject({ code: 'forbidden' });
  });

  it('不在版本内（inbox / live）→ illegal_transition', async () => {
    const r = await createRequirement(db, '吕品', { ...BRIEF, title: 'inbox', type: 'feature', requester: 'x' });
    await expect(unscheduleRequirement(db, '吕品', { requirementId: r.id, reason: 'x' }))
      .rejects.toMatchObject({ code: 'illegal_transition' });
  });
});

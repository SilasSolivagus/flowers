import { sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { assertTrigger } from '../state-machine.js';
import { recordEvent } from '../events.js';
import { AppError } from '../errors.js';
import { assertCan } from '../auth/guard.js';
import { asText, parseRequirementId, requirePlainObject } from '../validate.js';
import { lockRequirement, moveTo } from './lock.js';
import { parseDateOrThrow } from './schedule.js';

const MISSING_REASON = '免迭代直通必须写原因';

/**
 * 免迭代直通（2026-12-10）：`inbox / design / queue → ready`（`delivery_mode = 'adhoc'`）。
 *
 * 权限分层守门：
 * - `inbox / design`（跳过六问 / PRD / 条线评审）：仅条线负责人与超管可签发（`reassignOwner`）；
 * - `queue`（已过评审，仅不挂大版本迭代）：允许负责人本人 / 条线负责人 / 超管操作（`edit`）。
 *
 * 写入 `delivery_mode = 'adhoc'` 并清空 `release_id` / `commit_test_at`，确保时钟 `tick`
 * 不干涉也不报「没有排期版本」脏数据告警；若填了 `commitDueAt` 则保留作为预计完成日。
 */
export async function expediteRequirement(db: Db, actor: string, raw: unknown): Promise<{
  from: 'inbox' | 'design' | 'queue';
  state: 'ready';
  deliveryMode: 'adhoc';
}> {
  const input = requirePlainObject(raw);
  const requirementId = parseRequirementId(input);
  const reason = asText(input.reason).trim();
  if (reason === '') throw new AppError('missing_reason', MISSING_REASON);

  const rawDue = asText(input.commitDueAt).trim();
  const dueAt = rawDue === '' ? null : parseDateOrThrow(rawDue);

  return db.transaction(async (tx) => {
    const row = await lockRequirement(tx, requirementId);
    const ability = row.state === 'queue' ? 'edit' : 'reassignOwner';
    await assertCan(tx, actor, {
      ownerMemberId: row.owner_member_id,
      ownerLine: row.owner_line,
      state: row.state,
    }, ability);

    assertTrigger(row.state, 'ready', 'expedite');
    const from = row.state as 'inbox' | 'design' | 'queue';

    const dueSql = dueAt === null
      ? sql`commit_due_at = null`
      : sql`commit_due_at = ${dueAt.toISOString()}`;

    await moveTo(tx, requirementId, 'ready', sql`
      delivery_mode = 'adhoc',
      release_id = null,
      commit_test_at = null,
      ${dueSql}`);

    await recordEvent(tx, {
      requirementId,
      actor,
      type: 'requirement.expedited',
      payload: {
        from,
        to: 'ready',
        reason,
        commitDueAt: rawDue === '' ? null : rawDue,
      },
    });

    return { from, state: 'ready' as const, deliveryMode: 'adhoc' as const };
  });
}

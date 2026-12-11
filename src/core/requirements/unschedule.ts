import { sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { assertTrigger } from '../state-machine.js';
import { recordEvent } from '../events.js';
import { AppError } from '../errors.js';
import { asText, parseRequirementId, requirePlainObject } from '../validate.js';
import { assertCan } from '../auth/guard.js';
import { lockRequirement, moveTo } from './lock.js';

const MISSING_REASON = '移出版本必须写原因';

/**
 * 移出版本 / 退回待排期（2026-12-11）：`ready / dev / test → queue`。
 *
 * ── 为什么需要这条边
 *
 * 需求延期或改期、但目标新版本还没建时，`reopen`（dev → ready）保留旧版本与旧提测日，
 * 5 分钟内会被时钟重新推回 dev / test；`reschedule` 又要求必须选一个已存在的目标版本。
 * 本动作把需求从当前版本解绑（清掉 `release_id / commit_test_at / commit_due_at`，
 * `delivery_mode` 复位为 `release`），稳稳退回「待排期」，同时保留 PRD 与评审记录。
 */
export async function unscheduleRequirement(db: Db, actor: string, raw: unknown): Promise<{
  state: 'queue';
}> {
  const input = requirePlainObject(raw);
  const reason = asText(input.reason).trim();
  if (!reason) throw new AppError('missing_reason', MISSING_REASON);

  const requirementId = parseRequirementId(input);

  return db.transaction(async (tx) => {
    const row = await lockRequirement(tx, requirementId);

    await assertCan(tx, actor, {
      ownerMemberId: row.owner_member_id, ownerLine: row.owner_line, state: row.state,
    }, 'edit');

    assertTrigger(row.state, 'queue', 'unschedule');

    const before = await tx.execute<{
      release_name: string | null; commit_test_at: string | null; commit_due_at: string | null;
    }>(sql`
      select rel.name as release_name, r.commit_test_at::text as commit_test_at,
             r.commit_due_at::text as commit_due_at
        from requirements r
        left join releases rel on rel.id = r.release_id
       where r.id = ${requirementId}`);

    await moveTo(tx, requirementId, 'queue');
    await tx.execute(sql`
      update requirements
         set delivery_mode = 'release', release_id = null, commit_test_at = null, commit_due_at = null
       where id = ${requirementId}`);

    await recordEvent(tx, {
      requirementId,
      actor,
      type: 'requirement.unscheduled',
      payload: {
        from: row.state,
        to: 'queue',
        reason,
        release: before.rows[0]?.release_name ?? null,
        commitTestAt: before.rows[0]?.commit_test_at ?? null,
        commitDueAt: before.rows[0]?.commit_due_at ?? null,
      },
    });

    return { state: 'queue' as const };
  });
}

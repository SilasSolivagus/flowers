import type { Db } from '../../db/client.js';
import { assertTrigger } from '../state-machine.js';
import { recordEvent } from '../events.js';
import { AppError } from '../errors.js';
import { assertCan } from '../auth/guard.js';
import { parseRequirementId, requirePlainObject } from '../validate.js';
import { lockRequirement, moveTo } from './lock.js';

/**
 * 非迭代开始测试（2026-12-30）：`dev → test`。
 *
 * 仅对 `delivery_mode = 'adhoc'` 生效：标准迭代需求仍由时钟按提测日自动推进，
 * 非迭代需求没有版本与提测日，由负责人 / 条线负责人 / 超管手动推入测试中。
 */
export async function startTestRequirement(db: Db, actor: string, raw: unknown): Promise<{
  state: 'test';
}> {
  const input = requirePlainObject(raw);
  const requirementId = parseRequirementId(input);

  return db.transaction(async (tx) => {
    const row = await lockRequirement(tx, requirementId);
    await assertCan(tx, actor, {
      ownerMemberId: row.owner_member_id,
      ownerLine: row.owner_line,
      state: row.state,
    }, 'edit');

    assertTrigger(row.state, 'test', 'start_test');
    if (row.delivery_mode !== 'adhoc') {
      throw new AppError('illegal_transition', '标准迭代需求按提测日自动进入测试中，无需手动开始');
    }

    await moveTo(tx, requirementId, 'test');
    await recordEvent(tx, {
      requirementId,
      actor,
      type: 'requirement.started_test',
      payload: { from: 'dev', to: 'test' },
    });

    return { state: 'test' as const };
  });
}

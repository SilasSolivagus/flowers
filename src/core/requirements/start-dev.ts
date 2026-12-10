import type { Db } from '../../db/client.js';
import { assertTrigger } from '../state-machine.js';
import { recordEvent } from '../events.js';
import { AppError } from '../errors.js';
import { assertCan } from '../auth/guard.js';
import { parseRequirementId, requirePlainObject } from '../validate.js';
import { lockRequirement, moveTo } from './lock.js';

/**
 * 非迭代开始开发（2026-12-10）：`ready → dev`。
 *
 * 仅对 `delivery_mode = 'adhoc'` 生效：标准迭代需求仍由时钟按版本开工日自动推进，
 * 防止绕过版本窗口抢跑；非迭代需求没有版本开工日，由负责人 / 条线负责人 / 超管手动开工。
 */
export async function startDevRequirement(db: Db, actor: string, raw: unknown): Promise<{
  state: 'dev';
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

    assertTrigger(row.state, 'dev', 'start_dev');
    if (row.delivery_mode !== 'adhoc') {
      throw new AppError('illegal_transition', '标准迭代需求按版本开工日自动进入开发中，无需手动开始');
    }

    await moveTo(tx, requirementId, 'dev');
    await recordEvent(tx, {
      requirementId,
      actor,
      type: 'requirement.started_dev',
      payload: { from: 'ready', to: 'dev' },
    });

    return { state: 'dev' as const };
  });
}

import type { Db } from '../../db/client.js';
import { AppError } from '../errors.js';
import { assertTrigger } from '../state-machine.js';
import { recordEvent } from '../events.js';
import { assertCan } from '../auth/guard.js';
import { asText, parseRequirementId, requirePlainObject } from '../validate.js';
import { lockRequirement, moveTo } from './lock.js';

const DEFAULT_REASON = '手动确认上线';

/**
 * 手动确认上线（2026-12-10）：`dev / test → live`。
 *
 * 解决提前发版、热插需求或不跟随固定迭代上线的需求在「开发中 / 测试中」无法由 PM
 * 收口的问题。权限复用 `edit`（负责人本人 / 负责人所在条线的负责人 / 超管），不依赖
 * 超管「状态校准」；保留历史 `release_id` 与日期便于事后复盘提前发版情况。
 */
export async function launchRequirement(db: Db, actor: string, raw: unknown): Promise<{
  from: 'dev' | 'test';
  state: 'live';
}> {
  const input = requirePlainObject(raw);
  const requirementId = parseRequirementId(input);
  const rawReason = asText(input.reason).trim();
  const reason = rawReason === '' ? DEFAULT_REASON : rawReason;

  return db.transaction(async (tx) => {
    const row = await lockRequirement(tx, requirementId);
    await assertCan(tx, actor, {
      ownerMemberId: row.owner_member_id,
      ownerLine: row.owner_line,
      state: row.state,
    }, 'edit');

    assertTrigger(row.state, 'live', 'launch');
    if (row.config_check === 'pending') {
      throw new AppError('config_check_pending', '该需求还有未通过预发自检的后台配置，请先逐项确认通过后再上线');
    }
    const from = row.state as 'dev' | 'test';

    await moveTo(tx, requirementId, 'live');
    await recordEvent(tx, {
      requirementId,
      actor,
      type: 'requirement.launched',
      payload: { from, to: 'live', reason },
    });

    return { from, state: 'live' as const };
  });
}

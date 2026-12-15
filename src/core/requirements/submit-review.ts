import { sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { assertTrigger } from '../state-machine.js';
import { recordEvent } from '../events.js';
import { AppError } from '../errors.js';
import { asText, parseRequirementId, requirePlainObject } from '../validate.js';
import { assertCan } from '../auth/guard.js';
import { lockRequirement, moveTo } from './lock.js';
import { assignReviewer } from './review.js';

/** 跳过评估直提评审时写进 skip_reason 的固定文案（报表按它识别这条捷径）。 */
export const SKIP_EVALUATION_REASON = '跳过评估，直接提交 PRD';

/**
 * 提交评审：design → review，或 inbox → review（跳过评估）。
 *
 * PRD 链接的校验放在事务之前：空白链接是最常见的用户错误，没必要占一条连接、
 * 开一个事务再回滚；也让「校验先于查行」这件事可以被单独测试。
 *
 * 锁行语义见 lock.ts：并发双提交时后来者会等前者提交，看到 state 已变成
 * review，于是撞 illegal_transition，而不是两次都成功。
 */
export async function submitReview(db: Db, actor: string, raw: unknown) {
  // 入口守卫，全部在事务之前：非对象 → '参数不合法'；非 uuid 会被 PG 以 22P02 拒绝，
  // 那不是 AppError，控制器按 code 分支时只能当未知错误。
  const input = requirePlainObject(raw);

  // 字段整个缺失（运行时 undefined）也要落到同一个中文错误，而不是 TypeError。
  const url = asText(input.prdUrl);
  if (!url) throw new AppError('missing_prd', '提交评审必须填正式 PRD 链接');

  let configCheck: 'none' | 'pending' | undefined;
  if (input.configCheck !== undefined) {
    if (input.configCheck !== 'none' && input.configCheck !== 'pending') {
      throw new AppError('invalid', '业务配置须为无配置或待自检');
    }
    configCheck = input.configCheck;
  }

  const requirementId = parseRequirementId(input);

  return db.transaction(async (tx) => {
    const row = await lockRequirement(tx, requirementId);
    // 权限先于状态门与 prd 门（见 evaluate.ts 的同一段注释）。
    await assertCan(tx, actor, {
      ownerMemberId: row.owner_member_id, ownerLine: row.owner_line, state: row.state,
    }, 'edit');
    // prd 门的判定依据是**这次要写进 prd_url 的那个链接**（上面已校验非空），
    // 不是库里那一列——首次提交时库里还是 null。两处都是同一件事：没链接不让进评审。
    assertTrigger(row.state, 'review', 'submit_review', { hasPrd: !!url });

    const skipped = row.state === 'inbox';
    await moveTo(tx, requirementId, 'review', sql`
      prd_url = ${url},
      config_check = case when ${configCheck !== undefined} then ${configCheck ?? null}
                          else config_check end,
      skip_reason = case when ${skipped} then ${SKIP_EVALUATION_REASON}
                         else skip_reason end`);

    await recordEvent(tx, {
      requirementId, actor, type: 'requirement.review_requested',
      payload: {
        from: row.state, to: 'review', prdUrl: url, skippedEvaluation: skipped,
        ...(configCheck !== undefined ? { configCheck } : {}),
      },
    });

    // 派单：按**负责人所在条线**选评审人、写 review_assignments（verdict='handed'）。
    // 必须留在同一个事务里：那条线没配负责人时抛 no_reviewer，状态推进要跟着回滚，
    // 否则需求会停在「待评审」却没人接。review.ts 不反向 import 本文件，没有循环。
    // 负责人没有条线（超管）时它返回 null 且不写派单行——超管自己签（见 review.ts）。
    await assignReviewer(tx, requirementId);

    return { state: 'review' as const, skippedEvaluation: skipped };
  });
}

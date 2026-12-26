'use server';

import { revalidatePath } from 'next/cache';
import { AppError } from '../../src/core/errors';
import { isAdmin } from '../../src/core/auth/roles';
import { currentMemberRow } from '../../src/core/read/member';
import { applyPendingBatch, ignorePendingBatch } from '../../mcp/ui-library';

/**
 * 「发版待确认」的两个动作：确认换新、忽略本次。
 *
 * 只有超管能点（拍板 5：点确认才覆盖 `library/`，这是唯一能改正式母版的入口）。
 * 这一层只做 Next 专有的事：取字段、判身份、把 `AppError` 翻成一句话、失效页面。
 */
export type PendingResult = { ok: true; message: string } | { ok: false; message: string };

function field(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === 'string' ? value.trim() : '';
}

async function decide(formData: FormData, work: (batchId: string, actor: string) => string): Promise<PendingResult> {
  try {
    const actor = await currentMemberRow();
    if (!isAdmin(actor)) return { ok: false, message: '只有超管可以处理换新' };
    const message = work(field(formData, 'batchId'), actor.name);
    revalidatePath('/ui-library');
    return { ok: true, message };
  } catch (error) {
    if (error instanceof AppError) return { ok: false, message: error.message };
    throw error;
  }
}

export async function confirmPendingAction(_prev: PendingResult | null, formData: FormData): Promise<PendingResult> {
  return decide(formData, (batchId, actor) => {
    const { applied } = applyPendingBatch(batchId, actor);
    return `已换新 ${applied} 个文件`;
  });
}

export async function ignorePendingAction(_prev: PendingResult | null, formData: FormData): Promise<PendingResult> {
  return decide(formData, (batchId, actor) => {
    ignorePendingBatch(batchId, actor);
    return '已忽略本次';
  });
}

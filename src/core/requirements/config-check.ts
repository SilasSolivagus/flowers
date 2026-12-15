import { sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { assertCan, requireActor } from '../auth/guard.js';
import type { Exec } from '../auth/members.js';
import { AppError } from '../errors.js';
import { recordEvent } from '../events.js';
import {
  listConfigItemsForRequirement, uploadConfigScreenshotInSheet, verifyConfigItemsInSheet,
  type ConfigSheetOptions,
} from '../sheet/config-sheet.js';
import { parseRequirementId, requirePlainObject } from '../validate.js';
import { lockRequirement, type Locked } from './lock.js';

export { configSheetUrl } from '../sheet/config-sheet.js';
export type ConfigCheck = NonNullable<Locked['config_check']>;
export const CONFIG_CHECK_LABEL: Record<ConfigCheck, string> = {
  none: '无配置', pending: '待自检', passed: '预发已通过',
};

export function configCheckLabel(value: string | null | undefined): string {
  if (value === 'none' || value === 'pending' || value === 'passed') return CONFIG_CHECK_LABEL[value];
  return '未标注';
}

type ConfigRow = Pick<Locked, 'number' | 'title' | 'state' | 'config_check' | 'owner_member_id' | 'owner_line'>;

async function readRequirement(db: Db, id: string): Promise<ConfigRow> {
  const result = await db.execute<ConfigRow>(sql`
    select r.number, r.title, r.state, r.config_check, r.owner_member_id, m.line as owner_line
      from requirements r left join members m on m.id = r.owner_member_id
     where r.id = ${id} and r.deleted_at is null`);
  const row = result.rows[0];
  if (!row) throw new AppError('not_found', '找不到这条需求');
  return row;
}

function assertConfigEdit(db: Exec, actor: string, row: ConfigRow) {
  return assertCan(db, actor, {
    ownerMemberId: row.owner_member_id, ownerLine: row.owner_line, state: row.state,
  }, 'edit');
}

export async function setConfigMode(db: Db, actor: string, raw: unknown) {
  const input = requirePlainObject(raw);
  const requirementId = parseRequirementId(input);
  const mode = input.mode;
  if (mode !== 'none' && mode !== 'pending') throw new AppError('invalid', '配置模式须为无配置或待预发自检');

  return db.transaction(async tx => {
    const row = await lockRequirement(tx, requirementId);
    await assertConfigEdit(tx, actor, row);
    await tx.execute(sql`update requirements set config_check = ${mode} where id = ${requirementId}`);
    await recordEvent(tx, {
      requirementId, actor, type: 'requirement.config_check_updated', payload: { from: row.config_check, to: mode },
    });
    return { configCheck: mode } as const;
  });
}

export async function getConfigChecklist(db: Db, actor: string, raw: unknown, sheetOpts: ConfigSheetOptions = {}) {
  const input = requirePlainObject(raw);
  const requirementId = parseRequirementId(input);
  await requireActor(db, actor);
  const row = await readRequirement(db, requirementId);
  const checklist = await listConfigItemsForRequirement(row, { ...sheetOpts, refresh: input.refresh === true });
  return { requirementId, number: row.number, title: row.title, configCheck: row.config_check, ...checklist };
}

export async function verifyConfigItems(db: Db, actor: string, raw: unknown, sheetOpts: ConfigSheetOptions = {}) {
  const input = requirePlainObject(raw);
  const requirementId = parseRequirementId(input);
  if (!Array.isArray(input.recordIds) || !input.recordIds.every((id): id is string => typeof id === 'string' && !!id.trim())) {
    throw new AppError('invalid', '请提供勾选配置项的记录编号');
  }
  const verifiedRecordIds = [...new Set(input.recordIds)];
  const requirement = await readRequirement(db, requirementId);
  const member = await assertConfigEdit(db, actor, requirement);
  const result = await verifyConfigItemsInSheet(requirement, verifiedRecordIds, {
    name: member.name, wecomUserId: member.wecomUserId ?? null,
  }, sheetOpts);

  return db.transaction(async tx => {
    const row = await lockRequirement(tx, requirementId);
    await assertConfigEdit(tx, actor, row);
    const from = row.config_check;
    const to: ConfigCheck = result.allPassed || from === 'passed' ? 'passed' : 'pending';
    await tx.execute(sql`update requirements set config_check = ${to} where id = ${requirementId}`);
    await recordEvent(tx, {
      requirementId, actor, type: 'requirement.config_check_updated',
      payload: { from, to, verifiedRecordIds, updatedCount: result.updatedCount,
        remainingCount: result.remainingItems.length, allPassed: result.allPassed },
    });
    return { configCheck: to, ...result };
  });
}

export async function uploadConfigScreenshot(
  db: Db,
  actor: string,
  raw: {
    requirementId: string;
    recordId: string;
    fileName: string;
    bytes: Uint8Array;
    mimeType?: string;
  },
  sheetOpts: ConfigSheetOptions = {},
) {
  const input = requirePlainObject(raw);
  const requirementId = parseRequirementId(input);
  const recordId = typeof input.recordId === 'string' ? input.recordId.trim() : '';
  const fileName = typeof input.fileName === 'string' ? input.fileName.trim() : '';
  const bytes = input.bytes instanceof Uint8Array ? input.bytes : null;
  const mimeType = typeof input.mimeType === 'string' ? input.mimeType : undefined;
  if (!recordId) throw new AppError('invalid', '请提供配置项的记录编号');
  if (!fileName || !bytes) throw new AppError('invalid_file', '请提供截图文件');

  const requirement = await readRequirement(db, requirementId);
  await assertConfigEdit(db, actor, requirement);
  const result = await uploadConfigScreenshotInSheet(
    requirement, recordId, { fileName, bytes, mimeType }, sheetOpts,
  );
  await db.transaction(async tx => {
    await recordEvent(tx, {
      requirementId,
      actor,
      type: 'requirement.config_screenshot_uploaded',
      payload: {
        recordId: result.recordId,
        fileName: result.image.title,
        imageUrl: result.image.image_url,
        screenshotCount: result.screenshotCount,
      },
    });
  });
  return result;
}

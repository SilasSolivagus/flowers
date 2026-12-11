import { sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { configSheetUrl } from '../sheet/config-sheet.js';
import { enqueueOutbox, resolveOutboxBin, sendWebhook } from './wecom.js';

export const KIND_RELEASE_CONFIG = 'release_config';

export type ReleaseConfigItem = {
  number: number;
  title: string;
  owner: string | null;
  ownerWecomUserId?: string | null;
  configCheck: 'pending' | 'passed' | 'none' | 'unmarked';
};

export type ReleaseConfigGroup = {
  releaseId: string;
  releaseName: string;
  releaseDate: string;
  pending: ReleaseConfigItem[];
  passed: ReleaseConfigItem[];
  none?: ReleaseConfigItem[];
  unmarked?: ReleaseConfigItem[];
};

export function renderReleaseConfigBrief(
  group: ReleaseConfigGroup,
  sheetUrl: string = configSheetUrl(),
): string | null {
  const none = group.none ?? [];
  const unmarked = group.unmarked ?? [];
  const total = group.pending.length + group.passed.length + none.length + unmarked.length;
  if (total === 0) return null;

  const todoCount = group.pending.length + unmarked.length;
  if (todoCount === 0) {
    if (group.passed.length > 0) {
      const noneSuffix = none.length > 0 ? `，另 ${none.length} 项已标无配置` : '';
      return [
        `<font color="info">业务配置已就绪</font><font color="comment"> · 123云盘</font>`,
        `**[${group.releaseName} 发版前业务配置自检已全部通过](${sheetUrl})**`,
        `> 共 ${group.passed.length} 项涉及业务配置的需求已完成预发核对${noneSuffix}，可正常发版`,
        `<font color="comment">产研交付同步 · ${group.releaseDate} 版本</font>`,
      ].join('\n');
    }
    return [
      `<font color="info">业务配置已就绪</font><font color="comment"> · 123云盘</font>`,
      `**[${group.releaseName} 发版前业务配置确认：本期无后台配置](${sheetUrl})**`,
      `> 共 ${none.length} 项需求均已标为「无配置」，可正常发版`,
      `<font color="comment">产研交付同步 · ${group.releaseDate} 版本</font>`,
    ].join('\n');
  }

  const fmtOwner = (item: ReleaseConfigItem) => {
    const who = item.owner?.trim() || '未指派';
    const uid = item.ownerWecomUserId?.trim();
    return uid ? `${who} <@${uid}>` : who;
  };
  const pendingLines = group.pending.map(item => `> PAN-${item.number} ${item.title} · 待预发自检 · ${fmtOwner(item)}`);
  const unmarkedLines = unmarked.map(item => `> PAN-${item.number} ${item.title} · 未标是否涉及配置 · ${fmtOwner(item)}`);
  const lines = [
    `<font color="warning">业务配置待确认/自检</font><font color="comment"> · 123云盘</font>`,
    `**[${group.releaseName} 发版前尚有 ${todoCount} 项待处理 · 打开业务配置自检总表](${sheetUrl})**`,
    ...pendingLines,
    ...unmarkedLines,
  ];
  const doneParts: string[] = [];
  if (group.passed.length > 0) doneParts.push(`已通过 ${group.passed.length} 项`);
  if (none.length > 0) doneParts.push(`无配置 ${none.length} 项`);
  if (doneParts.length > 0) {
    lines.push(`> 已确认：${doneParts.join(' / ')}`);
  }
  lines.push(`<font color="comment">产研交付同步 · ${group.releaseDate} 版本</font>`);
  return lines.join('\n');
}

export function tomorrowDateKeyInShanghai(now: Date = new Date()): string {
  const shanghaiMs = now.getTime() + 8 * 60 * 60 * 1000 + 24 * 60 * 60 * 1000;
  return new Date(shanghaiMs).toISOString().slice(0, 10);
}

export async function listReleaseConfigGroupsForDate(
  db: Db,
  targetDateKey: string,
): Promise<ReleaseConfigGroup[]> {
  type Row = {
    release_id: string;
    release_name: string;
    release_date: string;
    number: number;
    title: string;
    owner: string | null;
    owner_wecom_userid: string | null;
    config_check: string | null;
  };
  const res = await db.execute<Row>(sql`
    select rel.id as release_id,
           rel.name as release_name,
           to_char(rel.release_date at time zone 'Asia/Shanghai', 'YYYY-MM-DD') as release_date,
           r.number,
           r.title,
           m.name as owner,
           m.wecom_userid as owner_wecom_userid,
           r.config_check
      from releases rel
      join requirements r on r.release_id = rel.id
      left join members m on m.id = r.owner_member_id
     where rel.deleted_at is null
       and r.deleted_at is null
       and r.state not in ('rejected', 'shelved')
       and to_char(rel.release_date at time zone 'Asia/Shanghai', 'YYYY-MM-DD') = ${targetDateKey}
     order by rel.release_date asc, rel.name asc, r.number asc`);

  const byRelease = new Map<string, ReleaseConfigGroup>();
  for (const row of res.rows) {
    let group = byRelease.get(row.release_id);
    if (!group) {
      group = {
        releaseId: row.release_id,
        releaseName: row.release_name,
        releaseDate: row.release_date,
        pending: [],
        passed: [],
        none: [],
        unmarked: [],
      };
      byRelease.set(row.release_id, group);
    }
    const rawCheck = row.config_check;
    const normalized: ReleaseConfigItem['configCheck'] =
      rawCheck === 'pending' || rawCheck === 'passed' || rawCheck === 'none' ? rawCheck : 'unmarked';
    const item: ReleaseConfigItem = {
      number: row.number,
      title: row.title,
      owner: row.owner,
      ownerWecomUserId: row.owner_wecom_userid,
      configCheck: normalized,
    };
    if (normalized === 'pending') group.pending.push(item);
    else if (normalized === 'passed') group.passed.push(item);
    else if (normalized === 'none') group.none!.push(item);
    else group.unmarked!.push(item);
  }
  return [...byRelease.values()];
}

export async function dispatchReleaseConfigBriefs(
  db: Db,
  opts: {
    webhook: string;
    target?: string;
    targetDateKey?: string;
    dryRun?: boolean;
    sheetUrl?: string;
    send?: (webhook: string, markdown: string) => ReturnType<typeof sendWebhook>;
  },
) {
  const targetDateKey = opts.targetDateKey ?? tomorrowDateKeyInShanghai();
  const groups = await listReleaseConfigGroupsForDate(db, targetDateKey);
  const outboxBin = opts.send ? null : resolveOutboxBin();
  const send = opts.send ?? sendWebhook;
  const sent: string[] = [];
  const skipped: string[] = [];
  const failed: Array<{ releaseName: string; message: string }> = [];
  const previews: Array<{ releaseName: string; ref: string; markdown: string }> = [];

  for (const group of groups) {
    const markdown = renderReleaseConfigBrief(group, opts.sheetUrl);
    if (!markdown) continue;
    const ref = `release-config:${group.releaseId}:${targetDateKey}`;
    const already = (await db.execute<{ n: number }>(sql`
      select count(*)::int as n from group_posts
       where kind = ${KIND_RELEASE_CONFIG} and ref = ${ref} and status = 'sent'`)).rows[0]?.n ?? 0;
    if (already > 0) {
      skipped.push(group.releaseName);
      continue;
    }
    if (opts.dryRun) {
      previews.push({ releaseName: group.releaseName, ref, markdown });
      continue;
    }
    await db.execute(sql`
      insert into group_posts (kind, ref, content, status)
      values (${KIND_RELEASE_CONFIG}, ${ref}, ${markdown}, 'pending')
      on conflict (kind, ref) do nothing`);
    const result = outboxBin !== null
      ? await enqueueOutbox({
        channel: 'webhook',
        target: opts.target ?? 'rd_leaders',
        type: 'markdown',
        dedupKey: `flowers-${ref}`,
        content: markdown,
      }, { bin: outboxBin })
      : await send(opts.webhook, markdown);
    if (result.ok) {
      await db.execute(sql`
        update group_posts set status = 'sent', posted_at = now(), attempts = attempts + 1
         where kind = ${KIND_RELEASE_CONFIG} and ref = ${ref}`);
      sent.push(group.releaseName);
    } else {
      await db.execute(sql`
        update group_posts set status = 'failed', error = ${result.message}, attempts = attempts + 1
         where kind = ${KIND_RELEASE_CONFIG} and ref = ${ref}`);
      failed.push({ releaseName: group.releaseName, message: result.message });
    }
  }
  return { targetDateKey, groupsCount: groups.length, sent, skipped, failed, previews };
}

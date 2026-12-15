/**
 * 企微需求收集智能表格 → Flowers 收集池（inbox）增量同步脚本。
 *
 * 默认仅拉取 create_time >= cutoff（默认 2026-12-11）且非终态、有标题的新增记录，
 * 通过 app_settings('intake_sheet.synced_records') 持久化去重，绝不重复建卡。
 *
 * Usage:
 *   npx tsx scripts/intake-sheet-sync.ts [--dry-run] [--cutoff 2026-12-11]
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { sql } from 'drizzle-orm';

import { db, pool } from '../src/db/client.js';
import { createRequirement } from '../src/core/requirements/create.js';
import { readSetting, writeSetting } from '../src/core/uemaster/settings.js';

const DEFAULT_DOCID = process.env.INTAKE_SHEET_DOCID ?? 's3_AZ4AigbQAKcCN1Qhdq3P6Sr6kH6rm';
const DEFAULT_SHEET_ID = process.env.INTAKE_SHEET_ID ?? 'tgbZEw';
const DEFAULT_CUTOFF = process.env.INTAKE_SHEET_CUTOFF ?? '2026-12-11';
const DEFAULT_ACTOR = process.env.INTAKE_SYNC_ACTOR ?? '房超';
const SETTING_KEY = 'intake_sheet.synced_records';
const SHEET_URL = `https://doc.weixin.qq.com/smartsheet/${DEFAULT_DOCID}?tab=${DEFAULT_SHEET_ID}`;
const TERMINAL_STATUSES = new Set(['已拒绝', '需求已上线']);

type MemberRow = { id: string; name: string; wecom_userid: string | null };
type SheetRecord = {
  record_id: string;
  create_time?: string;
  creator_name?: string;
  values?: Record<string, unknown>;
};

function cellText(v: unknown): string {
  if (!v) return '';
  if (typeof v === 'string') return v.trim();
  if (Array.isArray(v)) {
    return v
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object') {
          const obj = item as Record<string, unknown>;
          return String(obj.text ?? obj.userName ?? obj.name ?? obj.link ?? '');
        }
        return '';
      })
      .join('')
      .trim();
  }
  if (typeof v === 'object') {
    const obj = v as Record<string, unknown>;
    return String(obj.text ?? obj.userName ?? obj.name ?? '').trim();
  }
  return String(v).trim();
}

function extractUserIds(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .map((item) => (item && typeof item === 'object' ? String((item as Record<string, unknown>).userId ?? '') : ''))
    .filter((id) => id.trim() !== '');
}

export function routeOwnerMember(
  members: readonly MemberRow[],
  rawOwnerText: string,
  rawOwnerUserIds: readonly string[],
  title: string,
  desc: string,
): MemberRow | null {
  // 1. 优先按对接人企微 userid 或姓名精确命中在册 PM
  for (const uid of rawOwnerUserIds) {
    const hit = members.find((m) => m.wecom_userid && m.wecom_userid.trim() === uid.trim());
    if (hit) return hit;
  }
  if (rawOwnerText) {
    const hit = members.find((m) => rawOwnerText.includes(m.name));
    if (hit) return hit;
  }

  // 2. 对接人不是在册 PM（如业务/运营填了自己）时，按业务线关键词路由到条线负责人
  const text = `${title} ${desc}`.toLowerCase();
  const pick = (name: string) => members.find((m) => m.name === name) ?? null;

  if (/(收益|变现|会员|vip|付费|支付|广告|商品|拼多多|淘宝|天猫|京东|兑换|商业|促销|拉新|返佣|买量|包量|打赏|套餐|权益)/.test(text)) {
    return pick('赵越');
  }
  if (/(b端|直链|openapi|商户|企业|企业版|政企|sdk|api|大客户|对象存储|s3|图床|托管)/.test(text)) {
    return pick('李嘉');
  }
  // 功能组（含风控、审核、安全、C端基础体验与客户端）默认指向吕正豪
  return pick('吕正豪');
}

async function fetchAllRecords(docid: string, sheetId: string): Promise<SheetRecord[] | null> {
  const local = new URL('../../123pan-tools/wecom-quota/quota_guard.mjs', import.meta.url);
  const override = process.env.WECOM_QUOTA_GUARD_MJS;
  const moduleUrl = override ? pathToFileURL(override) : existsSync(local) ? local
    : pathToFileURL('/opt/123pan/tools/wecom-quota/quota_guard.mjs');
  const guard = await import(moduleUrl.href);
  const caller = 'flowers-intake-sync';
  const all: SheetRecord[] = [];
  let offset: number | null = null;
  for (let page = 0; page < 20; page += 1) {
    const args = ['smartsheet', 'records', 'list', '--docid', docid, '--sheet-id', sheetId, '--limit', '100'];
    if (offset !== null) args.push('--offset', String(offset));
    const [allowed, reason] = guard.checkAllow(caller, { tier: 'polling', pollingCap: 24 });
    if (!allowed) {
      console.log(`intake-sheet-sync: skipped due to ${reason}`);
      return null;
    }
    let raw: string;
    try {
      raw = execFileSync('wecom-cli', args, { encoding: 'utf8', timeout: 30_000, stdio: 'pipe' });
    } catch (err) {
      const failure = err as Error & { stderr?: string; stdout?: string };
      const detail = [failure.stderr, failure.stdout, failure.message].join('\n');
      if (!guard.isQuotaError(detail)) throw err;
      guard.markExhausted(caller, detail);
      console.log('intake-sheet-sync: skipped due to exhausted_640459');
      return null;
    }
    guard.recordRead(caller, 1);
    const parsed = JSON.parse(raw) as { records?: SheetRecord[]; has_more?: boolean; next?: number };
    const batch = parsed.records ?? [];
    all.push(...batch);
    if (!parsed.has_more || parsed.next === undefined || parsed.next === null) break;
    offset = parsed.next;
  }
  return all;
}

async function main() {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');
  const cutoffIdx = argv.indexOf('--cutoff');
  const cutoff = cutoffIdx >= 0 && argv[cutoffIdx + 1] ? argv[cutoffIdx + 1]! : DEFAULT_CUTOFF;

  const records = await fetchAllRecords(DEFAULT_DOCID, DEFAULT_SHEET_ID);
  if (records === null) return;

  const syncedRaw = await readSetting(db, SETTING_KEY);
  const synced: Record<string, string> = syncedRaw ? (JSON.parse(syncedRaw) as Record<string, string>) : {};

  const membersRes = await db.execute<MemberRow>(sql`
    select id, name, wecom_userid from members where deactivated_at is null order by name`);
  const members = membersRes.rows;

  const candidates = records
    .filter((r) => {
      if (!r.record_id || synced[r.record_id]) return false;
      const ctime = (r.create_time ?? '').trim();
      if (!ctime || ctime.slice(0, 10) < cutoff) return false;
      const vals = r.values ?? {};
      const title = cellText(vals['文本题']);
      const status = cellText(vals['状态']);
      if (!title || TERMINAL_STATUSES.has(status)) return false;
      return true;
    })
    .sort((a, b) => (a.create_time ?? '').localeCompare(b.create_time ?? ''));

  if (candidates.length === 0) {
    process.stdout.write(`intake-sheet-sync: 无新增待同步记录（cutoff=${cutoff}，已同步 ${Object.keys(synced).length} 条）\n`);
    return;
  }

  let createdCount = 0;
  for (const r of candidates) {
    const vals = r.values ?? {};
    const title = cellText(vals['文本题']);
    const desc = cellText(vals['详细描述']);
    const kind = cellText(vals['单选题']);
    const rawOwner = cellText(vals['对接人']);
    const rawOwnerUids = extractUserIds(vals['对接人']);
    const requester = (r.creator_name ?? '').trim() || rawOwner || '需求收集表';
    const owner = routeOwnerMember(members, rawOwner, rawOwnerUids, title, desc);

    const remarkParts = [`[需求收集表 ${r.record_id}]`];
    if (kind) remarkParts.push(`分类：${kind}`);
    if (rawOwner) remarkParts.push(`原对接人：${rawOwner}`);
    remarkParts.push(`原表：${SHEET_URL}`);

    if (dryRun) {
      process.stdout.write(
        `[dry-run] ${r.record_id} (${r.create_time}) -> inbox | owner=${owner?.name ?? '未指派'} | requester=${requester} | title=${title}\n`,
      );
      continue;
    }

    try {
      const created = await createRequirement(db, DEFAULT_ACTOR, {
        title,
        requester,
        ownerMemberId: owner?.id ?? null,
        problem: desc || null,
        remark: remarkParts.join('｜'),
        allowDuplicate: true,
      });
      const key = `PAN-${created.number}`;
      synced[r.record_id] = key;
      await writeSetting(db, SETTING_KEY, JSON.stringify(synced));
      createdCount += 1;
      process.stdout.write(
        `[created] ${r.record_id} -> ${key} (inbox) | owner=${owner?.name ?? '未指派'} | requester=${requester} | ${title}\n`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[failed] ${r.record_id} (${title}): ${msg}\n`);
      process.exitCode = 1;
    }
  }

  if (!dryRun) {
    process.stdout.write(`intake-sheet-sync: 本轮新增 ${createdCount} 条（累计已同步 ${Object.keys(synced).length} 条）\n`);
  }
}

main()
  .catch((err) => {
    process.stderr.write(`intake-sheet-sync fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });

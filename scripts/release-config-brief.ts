/**
 * 发版前 T-1 业务配置自检极简播报（发往产研 Leader 群专用 webhook）。
 *
 * ```bash
 * npx tsx scripts/release-config-brief.ts              # 检查明天发版的版本（有配置才发 1 条）
 * npx tsx scripts/release-config-brief.ts --dry-run    # 仅预览，不发送
 * npx tsx scripts/release-config-brief.ts --date 2026-12-15 --dry-run
 * ```
 */
import { db, pool } from '../src/db/client.js';
import {
  dispatchReleaseConfigBriefs,
  tomorrowDateKeyInShanghai,
} from '../src/core/notify/release-config-brief.js';

let dryRun = false;
let targetDateKey: string | undefined;
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === '--dry-run') { dryRun = true; continue; }
  if (arg === '--date') {
    const val = argv[i + 1];
    if (!val || !/^\d{4}-\d{2}-\d{2}$/.test(val)) {
      throw new Error('--date 需为 YYYY-MM-DD 格式');
    }
    targetDateKey = val;
    i += 1;
    continue;
  }
  throw new Error(`认不出的参数：${arg}（只认 --dry-run / --date YYYY-MM-DD）`);
}

const webhook = (process.env.FLOWERS_RELEASE_CONFIG_WEBHOOK ?? '').trim();

try {
  if (!dryRun && !webhook) {
    process.stderr.write('未配置 FLOWERS_RELEASE_CONFIG_WEBHOOK，跳过发送。\n');
    process.exitCode = 2;
  } else {
    const dateKey = targetDateKey ?? tomorrowDateKeyInShanghai();
    const res = await dispatchReleaseConfigBriefs(db, {
      webhook,
      targetDateKey: dateKey,
      dryRun,
    });
    if (dryRun) {
      if (res.previews.length === 0) {
        process.stdout.write(`[dry-run] ${res.targetDateKey} 无涉及业务配置的发版版本（静默）。\n`);
      } else {
        for (const p of res.previews) {
          process.stdout.write(`[dry-run] ${p.releaseName} (${p.ref})\n${p.markdown}\n\n`);
        }
      }
    } else if (res.sent.length === 0 && res.failed.length === 0) {
      process.stdout.write(`${res.targetDateKey}：无需发送（静默或已发送）。\n`);
    } else {
      for (const name of res.sent) process.stdout.write(`已发送：${name} 发版前配置自检简报\n`);
      for (const fail of res.failed) {
        process.stderr.write(`发送失败：${fail.releaseName} ${fail.message}\n`);
        process.exitCode = 1;
      }
    }
  }
} finally {
  await pool.end();
}

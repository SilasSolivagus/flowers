-- 交付模式（2026-12-10）：区分标准迭代需求（release）与非迭代/临时插单需求（adhoc）。
--
-- 为什么显式建列而不是用 release_id IS NULL 猜测：
-- clock/tick.ts 严格 fail-closed——标准迭代需求缺少 release_id 是脏数据告警，
-- 必须每天提醒超管修；而非迭代直通需求（delivery_mode = 'adhoc'）是有意不挂迭代、
-- 由人手动推进与确认上线的合法需求，时钟跳过且不报脏数据。

ALTER TABLE requirements
  ADD COLUMN IF NOT EXISTS delivery_mode text NOT NULL DEFAULT 'release'
  CHECK (delivery_mode IN ('release', 'adhoc'));

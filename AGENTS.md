# Flowers 开发、双路径交互与运维红线

1. **双路径体验并重（网页手动 + MCP/Agent）**：
   - 凡新增或改造面向 PM 的流程/门禁功能，设计阶段必须同时对齐两条操作路径：① **网页端手动操作**（尽量零切表、减少弹窗步骤，图片类输入优先支持点选 + `Cmd/Ctrl+V` 剪贴板粘贴）；② **MCP / REST 端操作**（工具描述写清 Agent 判断指引；涉及图片/二进制文件时，同时提供 MCP base64 工具与 REST `multipart/form-data` 接口）。
   - 外部表单（如企微智能表格）若 CLI 支持读写或图片上传，优先在 Flowers 内一键直传回写，不轻易把用户赶回外部表格手填。

2. **跨部门 / Leader 群自动化反馈零打扰原则**：
   - 面向产研 Leader 群的自动通知，默认遵循「**无事静默 + 关键节点（如发版前 T-1）单条极简纯文本 Markdown + 不 `@人` + `group_posts` 幂等防重**」，且严禁透出内部工具名或工程黑话。

3. **兼容与发布门禁**：
   - 修改 `submitReview` 等高频核心服务入参校验时，优先在网页表单 / MCP / REST 入口层强制必填，领域层保持向后兼容，避免击穿既有上百条单测。
   - 改动交付前必跑：`npm run typecheck && npm run design:check && npm run tokens:check && npm run mcp:build` + 定向 `vitest`（避开全量重型 uemaster 用例超时）。
   - `dogyun:/opt/flowers` 非 git 仓库：同步用 `rsync`（排除 `node_modules/.next/dist/data/.env*`），纯脚本变更可定点 `scp`，全站热更执行 `source .env.production && npm run build && npm run mcp:build && systemctl restart flowers`。

4. **企微汇总表同步与需求流转防坑红线**：
   - **电子表格动态定位与行数防越界**：读/写他人维护的企微电子表格（`queue-sheet`）必须先 `wecom-cli sheet get` 动态解析未隐藏的目标标题页签（如 `待排期需求`）与真实 `row_count`，严禁写死 `sheet_id` 或固定范围（如 `A1:A400`，超 `max_row` 会触发 `640027` 报错）；`sweepQueueSheet` 自动跳过已终态（`live / shelved / rejected`）需求；`callSheet` 非 0 退出须优先解析多行 JSON `error.message + code` 而非截断首行。
   - **版本解绑与非迭代通道**：延期需求在目标版本未建时走 `unschedule`（移出版本：`ready / dev / test → queue`，清空 `release_id` 与排期日、保留 PRD 与评审记录，避免 `reopen` 保留旧版本后被 5 分钟时钟推回）；不跟版本走的需求走「免迭代直通（`expedite`）→ 开始开发（`start_dev`）→ 确认上线（`launch`）」。

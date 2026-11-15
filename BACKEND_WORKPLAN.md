# 全栈后端收尾工作计划

- 版本：1.0（2026-11-14）
- 依据：[BACKEND_REQUIREMENTS.md](BACKEND_REQUIREMENTS.md)（D-01～D-23、FR、AC-01～AC-42、Q-01～Q-13）
- 用途：把"完整后端"剩余工作拆成可并行的工作包，明确文件所有权、接口规格与验收标准。**本文件由 lead 维护，执行者不得改动分工与规格**；需要变更时在完成报告中提出。

## 1. 基线与现状

已实现并通过自动验证（2026-11-14 实测）：

| 检查 | 结果 |
| --- | --- |
| `npm test` | 36 项通过 |
| `npm run build` | 成功 |
| `npm run audit` | 5 页面、31/31 组件可达 |
| `node tests/e2e.mjs` | 16 组通过，零运行错误 |
| 8 个全栈 e2e | 全通过（fullstack、guest-import、clear-retry、timer-handoff、timer-conflict、timer-new-round、sync-retention、offline） |

已有 35 个 `/api/v1` 路径（见 [server/openapi.json](server/openapi.json)）、15 张表、5 个迁移、15 分钟级登录限流、scrypt、HttpOnly 设备 Cookie、HMAC 游标、ETag/If-Match、幂等键、30 天候选保留。

## 2. 剩余工作总表

| 包 | 内容 | 关联 | 优先级 | 波次 | 文件所有权 |
| --- | --- | --- | --- | --- | --- |
| WP1 | 计时轮次冲突（两台离线各开一轮）全栈闭环 | FR-TIMER-08/09、AC-10 | P0 | 1 | `server/app.js`、`src/stores/study.js`、`src/composables/useFocusTimer.js`、`src/components/layout/AccountModal.vue`、`tests/timer-round-conflict.test.js`（新）、`tests/timer-new-round-conflict.e2e.mjs`、`tests/timer-handoff.e2e.mjs` |
| WP2 | 关闭/失联"待确认"与重连核对 | FR-TIMER-15~18、FR-LOGOUT-14、AC-21/22/38/42 | P0 | 2 | 同 WP1 的 server/app.js + 客户端计时 |
| WP3 | API 契约补全与覆盖缺口测试 | NFR-07、AC-05/06/07/11/15/19/20/33/34 | P1 | 1 | `tests/`（除 WP1 指定文件）、`scripts/generate-openapi.mjs`、`server/openapi.json` |
| WP4 | 42 条验收矩阵与文档同步 | 全量 | P1 | 1 | 根目录既有 `*.md` |
| WP5 | 数据维护作业、安全中间件、部署 | Q-06、NFR-03、Q-01 | P1 | 1 | 新文件 + `package.json`、`.env.example`、`Dockerfile`、`.dockerignore`、`DEPLOYMENT.md`（新） |
| WP6 | 版本链（FR-SYNC-12~15）与重置后恢复/迁移界面 | AC-23/24/25/27 | P2 | 2 | `src/stores/study.js`（同步段）、`src/views/SettingsView.vue`、`server/app.js`（数据重置段）、新测试 |
| WP7 | Android 关闭事件与后台/锁屏区分 | FR-TIMER-16/17、AC-38 | P2 | 3 | `android-app/` |
| WP8 | AC-18 真机离线冷启动与全量验收 | AC-18 | P2 | 3 | `VERIFICATION.md`、`android-app/VERIFICATION.md` |

## 3. 并行规范（必须遵守）

1. **文件所有权唯一**：只写总表"文件所有权"列给你的文件。需要别的文件配合时写进报告，由 lead 集成。
2. **禁止**：`npm run build`、`npm run test:e2e`、任何 `tests/*.e2e.mjs`（构建目录与端口由 lead 统一跑）、`git add/commit/push`、修改 `AGENTS.md`、新增 npm 依赖、改动 `package-lock.json`。
3. **允许**：`node --test tests/<你的测试文件>`、`node --check <改动的 js>`、`node -e` 一次性脚本（用 `:memory:` 数据库）。
4. **风格**：两空格缩进、双引号、分号、ESM；界面与错误文案用中文；错误统一走 `fail(status, CODE, 中文说明)`，响应体保持 `application/problem+json`；写入统一走 `write()` 包装（带幂等键、数据代次、事件）。
5. **迁移**：新增表/列必须追加 `migrations` 数组新版本，不得修改已发布迁移；`CREATE TABLE IF NOT EXISTS` 或 `ALTER TABLE` 必须可重复执行。
6. **事务**：一个业务动作 = 一个 `db.transaction(...).immediate()`，事件写入与外键变更同事务。
7. **不许回退既有行为**：现有 36 项测试必须继续全绿；改动响应结构时只能加字段。
8. **报告**：完成时给出「改动文件 + 新增接口 + 测试命令与结果 + 设计取舍 + 未完成风险」，不要粘贴大段代码。

## 4. WP1 规格：计时轮次冲突

### 4.1 目标
两台设备各自离线开新计时，联网后第二轮因 `409 ACTIVE_TIMER_EXISTS` 被拒。当前客户端把它标记为 `timerRoundConflict` 后只提示导出。改为：服务器保留两轮为候选，用户在界面上选择保留哪一轮，落败轮按实际专注时长结算一次、记一条专注记录，胜负都进入事件流同步到其他设备（FR-TIMER-08/09、AC-10）。

### 4.2 表（迁移 v6）
```sql
CREATE TABLE IF NOT EXISTS timer_conflicts(
  id TEXT PRIMARY KEY, space_id TEXT NOT NULL, epoch TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL DEFAULT 'open',
  candidates TEXT NOT NULL, created_at TEXT NOT NULL, resolved_at TEXT, selected_candidate TEXT
);
```
candidates 为 JSON 数组，每项 `{id, deviceId, clientModifiedAt, receivedAt, round:{...计时段}, revision}`；第一项固定 `id:"server"` 表示服务器上已有的活动轮。

### 4.3 接口（全部在 `/api/v1` 下，认证 + `X-Account-Id`）
| 方法路径 | 请求 | 响应 |
| --- | --- | --- |
| `POST /focus-timers/round-conflicts` | `{data:{id,sessionId,taskId,status,durationSeconds,remainingSeconds,deadlineAt,timeZone,createdAt,clientModifiedAt,deviceId}}`，需 `Idempotency-Key` | 无活动轮：`201 {data:{state:"created",timer,revision}}`；同 id/sessionId 已存在：`200 {data:{state:"existing",timer}}`；有活动轮：`201 {data:{id,state:"open",revision,candidates}}` |
| `GET /focus-timers/round-conflicts` | — | `{data:[{id,state,revision,candidates,resolvedAt,expiresAt}]}`，open + 已解决 30 天内 |
| `GET /focus-timers/round-conflicts/:id` | — | 详情：两轮当前 `revision` 与 `round`，`expiresAt`；过期返回 `410 CANDIDATE_EXPIRED` |
| `POST /focus-timers/round-conflicts/:id/resolve` | `{selectedCandidateId, baseConflictRevision, baseRounds:{"<candidateId>":revision}}` | 原子选择；`409 CONFLICT_STATE_CHANGED`（冲突版本或任一轮版本变化）；返回 `{data:{winner,loser,session}}` |

### 4.4 落地规则（resolve 事务内）
1. 校验 `baseConflictRevision` 与 `baseRounds` 给定的每一轮 `revision`，任一不符 → 409，不写任何数据。
2. 胜者保持/恢复为唯一活动轮（`running`/`paused`）；若胜者已是终态则拒绝 422。
3. 败者：`running` 时按 `endedAt ?? now` 推算 `remainingSeconds`（clamp 0..duration）；`elapsed = durationSeconds - remaining`；`elapsed>0` 写 `status:"ended"` 并按 `sessionId` 去重写一条专注记录（日期取该轮 `timeZone` 下 `endedAt` 的本地日期，`minutes = elapsed/60`）；`elapsed===0` 写 `cancelled` 且不生成记录。
4. 败者已有同 `sessionId` 的专注记录时不得重复写或覆盖已有记录（FR-TIMER-04）。
5. 冲突置 `state='resolved', selected_candidate=?, resolved_at=now, revision+1`，写 `timers` 与 `conflicts` 事件。
6. `POST /focus-timers` 命中活动轮时，409 响应体追加 `active`（活动轮快照 + revision）与 `hint:{endpoint:"/focus-timers/round-conflicts"}`，原有 `code` 不变。

### 4.5 客户端
1. `syncNow` 遇到 `ACTIVE_TIMER_EXISTS`（create）时调用新接口提交本机轮次为候选，把返回的 `conflictId` 记到队列项（保留 `timerRoundConflict` 标记以免重复提交），随后停止上传。
2. 账号弹窗新增"计时轮次冲突"区：列出候选（设备、本机修改时间、剩余/已完成状态、来源轮次），选择后调 resolve，成功后 `pullChanges` 并以胜者刷新本机计时与专注记录。
3. 解决失败（409）时刷新候选并要求重新选择；不允许静默丢弃任一轮。
4. 弹出文案用中文，说明"落败轮会按实际专注时长记为一条记录"。

### 4.6 验收
- 新增 `tests/timer-round-conflict.test.js`：并发两轮 → 提交候选 → 过期版本拒绝 → 选择胜者 → 落败轮只记一条记录 → 重复 resolve 幂等（或明确 409）→ 旧代次拒绝。
- `tests/timer-new-round-conflict.e2e.mjs` 改为：两台离线各开一轮，联网后看到候选、选择、两端最终同一轮且只有一条记录。
- 现有 `tests/timer-conflict.e2e.mjs`、`timer-handoff.e2e.mjs` 行为不得回退。

## 5. WP2 规格：待确认连接、关闭上报与重连核对（波次 2）

依据 FR-TIMER-15～18、FR-LOGOUT-14、D-19、D-23、AC-21/22/38/42。

### 5.1 连接状态
- `GET /focus-timers/current` 与 `GET /focus-timers/:id` 增加 `meta.connection = {state:"live"|"pending"|"none", activeDevices, lastSeenAt, windowSeconds:60}`。判定：同一账号最近 60 秒内有未撤销授权的设备活动为 live；活动轮存在但无设备活动为 **pending**；无活动轮为 none。
- **pending 不是暂停**：不得自动结束计时、不得写专注记录、不得把最后心跳时间当作关闭时刻（D-23 / FR-TIMER-18）。

### 5.2 心跳
`POST /focus-timers/:id/heartbeats`（authenticate，自然幂等，不需要 Idempotency-Key）
- 校验计时存在且属于当前空间；刷新 `grants.last_seen` 与 `device_activity`。
- 200：`{data:{timerId, timer:{...}, connection:{...}}}`；404 `NOT_FOUND`；410 `DATA_EPOCH_MISMATCH`（带 `X-Data-Epoch` 时）。

### 5.3 关闭上报
`POST /focus-timers/:id/device-departures` 增加可选 `reason: "app-close"|"logout"|"unknown"`（非法值 422）；不清除其它设备活动、不撤销授权；无 `device_activity` 行时也必须正常处理（不得因缺少记录而报错）；响应追加 `connection`。

### 5.4 重连核对
`POST /focus-timers/:id/reconciliations`（write 包装：`X-Data-Epoch` + `Idempotency-Key`）
- 请求：`{sessionId, observed:{status:"running"|"paused"|"completed"|"ended"|"cancelled", remainingSeconds, occurredAt, endedAt?}, deviceId?}`
- 按 `sessionId` 定位计时（不是 `id`），404 `TIMER_NOT_FOUND` 时客户端保留本机副本。
- 服务器已终态：200 `{data:{outcome:"server_finished",timer,session}}`，不写任何数据、不重复记账。
- 服务器活动 + 本机终态：按 `occurredAt` 结算（`remainingSeconds` clamp 0..duration，`elapsed=0` 记 cancelled 且不生成记录），200 `{data:{outcome:"applied",timer,session}}`。
- 两边都活动：剩余时长差 ≤5 秒 → `outcome:"in_sync"`；否则 → `outcome:"needs_decision"`，**不覆盖**服务器状态。
- 同一 `sessionId` 重复核对必须幂等（第二次返回 server_finished／applied 的结果而不新增记录）。

### 5.5 退出待处理结果
- `GET /auth/logout-operations/:grantId`：仅凭设备 Cookie 认证（不要 `X-Account-Id`），校验 grant 属于该设备；返回已存结果或 `{grantId, revoked:true, timerOutcome:"pending", timerId?}`。
- `POST /auth/logout-operations/:grantId/retry`：幂等重试未决的计时处理；目标轮次已变化或已终态时返回当前结论，不结束新轮次。
- `POST /auth/logout` 判定不了时返回 `timerOutcome:"pending"` 并附 `timerId`（已实现，复核即可）。

### 5.6 客户端
- `useFocusTimer`：运行中每 30 秒心跳（离线静默跳过）；`pagehide`/真正关闭时调用 departure（`reason:"app-close"`），后台/锁屏不下发；恢复前台立即心跳并调用 reconciliations 核对。
- 暴露 `window.__studysteadyLifecycle(kind)`，`kind` 为 `"show"|"hide"|"quit"`（Android 壳层通过 `evalJS` 调用，见 WP7）。
- `AccountModal`：显示"另一台设备正在接续 / 待确认"，pending 退出提供"重试撤销"按钮并区分授权、本机清理、计时三种结果。

### 5.7 契约
新增路由必须同步 `scripts/generate-openapi.mjs` 的路由表并重跑生成器，否则 `tests/contract.test.js` 会失败。

### 5.8 WP7 前端契约（Android 壳层依赖）
`window.__studysteadyLifecycle` 由网页实现：`"show"` 恢复心跳并核对；`"hide"` 停止心跳但不结束计时；`"quit"` 上报 `reason:"app-close"`。Android 壳层只负责在生命周期回调里调用它，不直接调 API。

## 6. WP3 规格：契约与测试缺口
1. `scripts/generate-openapi.mjs` 输出补全：`components.schemas`（Project、Task、Session、Settings、Timer、Conflict、Problem、Account、CursorPage）、每个路径的 `parameters`（`X-Account-Id`、`If-Match`、`Idempotency-Key`、`X-Data-Epoch`）、`responses`（含 400/401/403/404/409/410/412/422/428/429）与 `securitySchemes`；重新生成 `server/openapi.json`。
2. 新增 `tests/contract.test.js`：从 `createApp({dbPath:":memory:"})` 的 Express 路由栈提取 `method+path`（展平 `app._router.stack`，处理 `router` 挂载前缀），与 openapi 双向比对，任何漂移即失败；再用内置小校验器验证若干代表性响应体符合 schema（不引依赖）。
3. 补测未覆盖场景（每个文件独立，使用 `:memory:`）：
   - `tests/authorization.test.js`：撤销/过期授权返回 401/403；另一账号不受影响；`DELETE /auth/devices/:id` 后旧设备请求被拒（AC-11/15）。
   - `tests/conflict-concurrency.test.js`：`baseResourceRevision` 或 `baseConflictRevision` 过期 → 409 且无部分写入；编辑 vs 删除（AC-05/06/19/20）。
   - `tests/import-dedupe.test.js`：同 id 同内容建议跳过、同 id 不同内容列为冲突、不同 id 同名为疑似重复；跳过项目时关联映射有效（AC-33/34）。
   - `tests/cursor.test.js`：快照后持续写入最终全部可见；游标越界/过期 → 410 且本地修改仍保留（AC-07）。
4. 不得新增依赖；`npm test` 必须全绿。

## 7. WP4 规格：验收矩阵与文档
1. 新建 `BACKEND_ACCEPTANCE_MATRIX.md`：AC-01～AC-42 逐行给「FR 关联 / 实现位置(文件:行) / 自动证据(测试文件+用例名) / 状态(已通过|部分|未覆盖|并行任务中) / 缺口说明」。必须诚实：Android 真机、App 关闭、失联待确认、多轮冲突（WP1 交付前）标未完成。
2. 更新 `IMPLEMENTATION_STATUS.md`：写入 2026-11-14 实测数字、剩余包、禁止当作已交付的说明。
3. 更新 `VERIFICATION.md`：新增 2026-11-14 复核小节（36 项单元/16 组 e2e/8 个全栈套件/构建/审计），注明后续并行任务会追加用例。
4. 更新 `AGENTS.md`：结构段落仍在描述"浏览器专用"，改为前端 + `server/`（Express+SQLite）+ `android-app/`，补测试与部署命令。
5. `README.md`：测试命令表补 `npm run test:*` 与 `npm run db:maintain`（若届时存在）；部署段落指向 `DEPLOYMENT.md`（文件存在时才链接）。
6. 不夸大完成度：未验证的不写"已通过"。

## 8. WP5 规格：维护、加固、部署
1. `server/maintenance.js`：`export function runMaintenance(db, {now = new Date(), dryRun = false} = {})`，覆盖：90 天事件 + `event_retention`、操作结果过期、邮件令牌、导入预览、体验码、7 天未活跃演示实例（含其授权与空间记录）、已解决冲突 30 天、计时轮次冲突 30 天、90 天前撤销授权。返回各类计数；单事务；`dryRun` 只统计；可重复执行。
2. `scripts/maintain.mjs`：`node scripts/maintain.mjs [--dry-run] [--db <path>]`，输出 JSON 摘要，退出码 0/1。
3. `server/hardening.js`：`securityHeaders()`（`X-Content-Type-Options`、`Referrer-Policy`、`X-Frame-Options`、`Permissions-Policy`，生产加 HSTS）、`resolveTrustProxy(env)`、`assertProductionConfig(env)`（生产缺 SMTP 或用了开发邮箱直接抛错）。纯函数可单测，不依赖 app.js。
4. `Dockerfile` + `.dockerignore`：`node:22-bookworm-slim`、`npm ci --omit=dev`、better-sqlite3 编译依赖、非 root、`/data` 卷、`NODE_ENV=production`；**未在 Docker 中实测时必须在文件头注释与报告中说明**。
5. `DEPLOYMENT.md`：HTTPS 反向代理、环境变量表、单实例 SQLite 限制、备份/恢复（`npm run db:backup|restore`）、`npm run db:maintain` 定时任务、健康检查用 `GET /api/v1/auth/session`、静态托管（Netlify）只能跑前端的说明。
6. `.env.example` 补 `APP_PUBLIC_URL`、`TRUST_PROXY`、`RETENTION_DAYS`（若使用）。
7. 测试：`tests/maintenance.test.js`（造脏数据 → 清理 → 断言保留期边界与幂等）、`tests/hardening.test.js`（头存在、生产配置校验抛错）。
8. 若 Docker 不可用，跳过构建验证并注明。

## 9. 集成步骤（lead 执行）
1. 收齐各包报告 → 审 diff → 解决冲突。
2. 在 `server/app.js` 顶部挂 `securityHeaders()`、`resolveTrustProxy`，在 `cleanupRetention` 内调用 `runMaintenance`。
3. `npm run api:contract` 重新生成契约 → `npm test` → `npm run build` → `npm run audit` → `node tests/e2e.mjs` + 8 个全栈套件。
4. 更新文档中的最终数字；报告整体完成度与仍缺项。

## 10. 总验收（仍未完成的硬缺口）
- AC-18：Android 真机 HTTPS 离线冷启动（需真机，不能以桌面模拟替代）。
- AC-38/42：App 关闭通知与失联待确认（WP2 + Android 桥接）。
- AC-23/24：版本链严格语义（WP6 复核）。
- Q-01/Q-04/Q-05/Q-08 技术参数未定，对应实现只按当前最小假设。

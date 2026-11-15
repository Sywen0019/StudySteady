# Repository Guidelines

## Project Structure & Module Organization
StudySteady 由三部分组成：网页前端、Express 服务端和 Android 壳层。

- **网页前端**（Vue 3 + Vue Router + Vite）：`src/main.js` 启动应用，`src/App.vue` 提供外壳；路由页面在 `src/views/`，路由表在 `src/router/index.js`；按功能分组的组件在 `src/components/`，公共基础组件在 `components/ui/`。业务规则在 `src/stores/study.js`，按学习空间隔离的 IndexedDB 存储在 `src/stores/localDatabase.js`，共享计时在 `src/composables/useFocusTimer.js`，本地日期工具在 `src/utils/date.js`。全局样式在 `src/assets/styles.css`，静态文件在 `public/`。
- **服务端**（Express 5 + SQLite）：`server/app.js` 定义 `createApp()`、数据库表、`migrations` 数组和全部 `/api/v1` 路由；`server/index.js` 负责启动、静态资源与 SPA 回退；`server/mail.js` 提供开发收件箱或 SMTP。表结构与迁移都在 `app.js` 内，新增表/列只能向 `migrations` 追加新版本，已发布迁移不得修改，SQL 必须可重复执行。数据库文件默认在 `server/data/`，可用环境变量（如 `STUDYSTEADY_DB_PATH`）覆盖。
- **Android**（`android-app/`）：uni-app Vue 3 工程，通过 WebView 加载远程网页，负责原生窗口与状态栏适配。
- 测试在 `tests/`，维护脚本在 `scripts/`。`dist/`、`artifacts/` 和 `server/data/` 是生成或运行数据，不是源码。

## Build, Test, and Development Commands
使用 Node.js 22.12.0 或更新版本；`.nvmrc` 固定 22.12.0。项目没有格式化器或 linter。

- `npm ci`：按锁文件安装依赖。
- `npm run dev`：同时启动 Vite（默认 `http://localhost:5173`）和本机 API（默认 `127.0.0.1:3001`）。
- `npm run build`：生成生产构建到 `dist/`；`npm run preview` 本地预览。
- `npm start`：以生产模式启动 Express，并同源提供 `dist/`。
- `npm test`：运行 `tests/*.test.js`（Node 内置 `node:test`）。
- `npm run test:e2e`：运行 `tests/e2e.mjs` 的 16 组浏览器流程；需要先启动开发服务（或生产预览）。
- 全栈套件（会先 `npm run build`，各自使用临时数据库和私有端口）：`test:fullstack`、`test:guest-import`、`test:clear-retry`、`test:timer-handoff`、`test:timer-conflict`、`test:timer-new-round`、`test:sync-retention`、`test:settings-recovery`、`test:delete-conflict`、`test:offline`，另有 `node tests/timer-pending.e2e.mjs`（重连核对与待确认，约 90 秒）。
- `npm run audit`：检查主页面数量和 Vue 组件在入口依赖图中的可达性；不是依赖漏洞扫描。
- `npm run db:backup -- <目标文件>` / `npm run db:restore -- <源文件> <目标文件>`：SQLite 在线备份与恢复到新文件，不覆盖已有文件。
- `npm run db:maintain [-- --dry-run] [-- --db <路径>]`：按保留期清理事件、过期操作结果、邮件令牌和过期演示实例；部署与定时任务见 [DEPLOYMENT.md](DEPLOYMENT.md)。
- `npm run api:contract`：重新生成 `server/openapi.json`。**改动任何接口（路径、字段、状态码、请求头或参数）后必须重跑，并随代码一起提交生成结果**；`tests/contract.test.js` 会双向核对实现与契约，漂移直接失败。

浏览器测试首次使用前执行 `npx playwright install chromium`。构建与全栈套件依赖端口、`dist/` 和隔离数据库，并行开发时由协调者统一执行，避免与其他人的运行互相覆盖。

## Coding Style & Naming Conventions
Follow existing two-space indentation, double-quoted JavaScript strings, semicolons, and ES modules. Use Vue Composition API with `<script setup>`. Name components in PascalCase (`TaskEditor.vue`), route views `*View.vue`, and composables `use*.js`. Use camelCase for functions and variables and kebab-case for CSS classes. Reuse theme variables. Keep interface text consistent with the existing Chinese UI. Server errors use `fail(status, CODE, "中文说明")` and `application/problem+json`; writes go through the `write()` wrapper and one business action uses one `db.transaction(...).immediate()`.

## Testing Guidelines
Name unit tests `tests/*.test.js` and use `node:test` with strict assertions. Server tests should call `createApp({dbPath: ":memory:"})` and close the app afterwards. Cover changed business rules, persistence, import validation, timer/date edge cases, and every new API branch; no coverage threshold is configured. Browser scenarios live in `tests/e2e.mjs` and the full-stack `tests/*.e2e.mjs` suites. Install Chromium with `npx playwright install chromium`, start `npm run dev` separately for `test:e2e`, and set `BASE_URL` to target another server. Do not weaken existing tests: the 2026-11-14 integrated baseline is 89 unit/API tests and 11 full-stack suites; use the actual `npm test` count after any further change. Check responsive layouts and keyboard behavior for UI changes.

## Commit & Pull Request Guidelines
History uses descriptive imperative subjects, sometimes prefixed with `docs:`; no uniform convention is established. Write focused commits. PRs should explain behavior changes, link related issues, list validation performed (unit tests, affected `test:*` suites, `api:contract` when applicable), and include screenshots for UI changes.

## Data & Configuration
浏览器学习数据按游客/账号空间保存在 IndexedDB（`src/stores/localDatabase.js`）；旧版 `studysteady:v1` 与 `studysteady-focus-v1` 只在前端迁移成功后移除，迁移失败时保留原值。保留旧版 `version: 1` JSON 备份的读取与校验能力，导入先预览后追加，不整体替换现有数据。服务端使用单实例 SQLite（WAL），部署、备份和恢复前先确认数据库路径；SQLite 当前设计不支持多实例并发写。日期使用本地 `YYYY-MM-DD` 语义。Keep secrets out of source control; `.env` files are ignored, and production requires SMTP configuration.

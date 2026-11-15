# StudySteady 验收记录

## 2026-11-14：全栈后端复核

本次复核由 lead 在并行工作包合并后统一执行，覆盖单元/接口测试、契约生成与核对、生产构建、组件可达性、网页 e2e 与 8 个全栈套件。

- 环境：Windows；项目 Node.js v24.14.1、npm 11.11.0；Playwright 1.64.1（Chromium，headless）；SQLite 由 better-sqlite3 提供，浏览器流程使用隔离的临时数据库与浏览器配置。
- 范围：单元/接口测试、契约生成与双向核对、生产构建、组件可达性、16 组网页 e2e、8 个全栈 e2e 套件。
- 说明：本节数字是并行工作包（WP1/WP3/WP4/WP5）**合并后**由 lead 统一执行的结果，构建与浏览器套件不允许各包分别运行。合并内容：计时轮次冲突闭环、契约与覆盖缺口测试、维护作业与安全加固接入、验收矩阵。

| 检查 | 本次结果 | 范围 |
| --- | --- | --- |
| `npm test` | **89 项通过** | 18 个 `tests/*.test.js`：账号/授权/冲突并发/删除冲突/版本链/导入去重/游标/契约/计时轮次/连接状态与重连核对/退出待处理/保留期/加固/邮件/备份/本地数据层 |
| `npm run api:contract` | 44 个路径、54 个操作 | 与实现双向核对的机器可读契约；漂移即失败 |
| `npm run build` | 成功 | Vite 生产构建到 `dist/` |
| `npm run audit` | 5 个主页面；31 / 31 个网页 Vue 组件在入口依赖图中可达 | 组件可达性，不是依赖漏洞扫描 |
| `node tests/e2e.mjs` | 16 组通过，零页面运行错误 | 开发或预览服务器 + 隔离 Chromium，覆盖主要业务、窄屏和弹窗键盘流程 |
| 11 个全栈 e2e 套件 | 全部通过 | fullstack、guest-import、clear-retry、timer-handoff、timer-conflict、timer-new-round、sync-retention、settings-recovery、offline、timer-pending（约 86 秒）、delete-conflict（8 个场景） |

未在本次复核中执行或无法由桌面浏览器替代的项目：

1. Android 真机 HTTPS 离线冷启动、存储不足、重启恢复和资源更新（AC-18，需 WP8 真机记录）。
2. App 关闭与失联待确认真机行为（AC-38/AC-42）：服务端心跳、`pending` 与重连核对已合并并有接口用例，Android 壳层桥接已实现但只做过离屏模拟，需要真机验证 `quit` 送达率与杀进程后的待确认行为。
3. **真实旧版本升级**：仓库没有任何提交包含 `server/app.js`，修复前的实现只存在于当时的工作区，没有可复现的旧构建或旧浏览器配置样本；旧队列兼容只由“旧结构队列”场景覆盖（按修复前字段构造 IndexedDB 数据，非真实旧版产物）。另：旧计时轮次不随学习数据导入。
4. Docker 构建（WP5 明确未在真实 Docker 中实测）、生产反向代理与 HTTPS 部署验证。安全头、`trust proxy` 与维护作业已接入 `server/app.js`，生产配置校验已接入 `server/index.js`。

逐条验收状态与证据见 [后端验收矩阵](BACKEND_ACCEPTANCE_MATRIX.md)；当前进度与剩余工作包见 [全栈接入进度](IMPLEMENTATION_STATUS.md)。

## 2026-10-30：历史复核（数字为当日快照，已过期）

网页使用当前工作区源码；浏览器流程通过仅监听本机的 Vite 开发服务器和独立 Chromium 会话运行，不读取用户浏览器配置或数据。表中的 Android 构建命令在 `android-app/` 目录执行。

| 检查 | 本次结果 | 范围 |
| --- | --- | --- |
| `npm test` | 12 项通过 | 数据、日期和专注计时的单元测试 |
| `npm run audit` | 5 个主页面；30 / 30 个网页 Vue 组件在入口依赖图中可达 | 不包含独立 Android 工程，也不是依赖漏洞扫描 |
| `npm run build` | 成功 | 网页生产资源构建 |
| `npm run test:e2e` | 16 组通过，无页面运行错误 | 本机开发服务器与隔离 Chromium，覆盖主要业务、窄屏和弹窗键盘流程 |
| Android `npm run build:app` / `npm run build:h5` | 均成功 | 分别生成 App 和 H5 资源，不等于生成或验证独立 APK |

Android 既有真机检查的设备、日期和未覆盖范围见 [Android 验证记录](android-app/VERIFICATION.md)；上述构建没有重新执行真机回归，也不能证明远程网站已经包含当前本地网页修改。

## 2026-10-25：网页历史验收

验证日期：2026-10-25。浏览器测试使用独立 Chromium 会话，不影响用户浏览器数据。

| 验收项 | 实际结果 | 复现方式 |
| --- | --- | --- |
| 独立页面 ≥ 3 | 5 个主页面，另有 404 页面；Vue Router History 导航 | `npm run audit` |
| 实际使用 Vue SFC ≥ 15 | 30 / 30 个 SFC 可从入口依赖图访问，无孤立组件 | `npm run audit` |
| Vue 教程知识点 | 15 项均用于真实业务，含 Props、Emits、Slots、模板引用等 | `VUE_COVERAGE.md` |
| 数据层和计时 | 12 项测试全部通过 | `npm test` |
| 浏览器业务流程 | 16 组全部通过；开发服务和生产预览均通过，零页面运行错误 | `npm run test:e2e` |
| 生产构建 | Vite 构建成功，页面按路由分块，输出 `dist/` | `npm run build` |
| 移动端 | 390px 五页无横向溢出；360px 项目按钮、日历和任务编辑可用 | 浏览器测试第 15–16 组 |
| 键盘可访问性 | 自动聚焦、Tab/Shift+Tab 焦点循环、Esc 关闭及返回触发按钮 | 浏览器测试第 16 组 |
| Netlify 部署 | 构建参数、Node 版本与 SPA 回退已配置；`dist/_redirects` 随构建生成 | `netlify.toml`、`public/_redirects` |

浏览器验证覆盖：任务和项目增删改查、完成及重新打开、刷新恢复、搜索及组合筛选、看板拖拽和状态选择、删除项目保留任务、日历月份和截止日期、昵称及主题、JSON 导出导入、无效备份保护、取消清空、恢复演示和空数据页面。

数据层验证额外覆盖：跨月和闰年日期、损坏存储恢复、专注暂停和刷新恢复、截止日期记账、防重复记录、重置数据取消计时，以及删除关联任务后保留专注。

生产预览复测：先执行 `npm run build` 与 `npm run preview -- --port 4173`，再将 `BASE_URL` 环境变量设为 `http://127.0.0.1:4173` 并执行 `npm run test:e2e`。

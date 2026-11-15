# StudySteady

> 当前展示地址为 [studysteady.pages.dev](https://studysteady.pages.dev)。网页由 Cloudflare Pages 托管，Express 后端和 SQLite 数据库运行在本地电脑，通过 Cloudflare Tunnel 连接。展示前双击根目录的 `启动演示.cmd`，等待“演示已就绪”。

StudySteady 是一个学习计划管理项目，可以按项目整理任务、安排截止日期、记录专注时长和查看学习统计。网页使用 Vue 3 开发，服务端使用 Express 和 SQLite，Android 端通过 uni-app 的 WebView 加载网页。游客在本机保存学习数据，账号空间支持联网同步及离线操作重连处理。各项功能的验证范围和待完成事项见 [全栈接入进度](IMPLEMENTATION_STATUS.md)。

仓库包含一个根目录工程（网页 + 服务端，共用 `package.json`）和独立的 Android 工程，分别安装依赖、运行和构建：

| 工程    | 目录             | 技术栈                                                  |
| ------- | ---------------- | ------------------------------------------------------- |
| 网页    | 仓库根目录（`src/`） | Vue 3、Vue Router 4、Vite 7、Lucide，图表使用 SVG / CSS |
| 服务端  | 仓库根目录（`server/`） | Express 5、SQLite（better-sqlite3）、nodemailer        |
| Android | `android-app/` | uni-app Vue 3、Vite 5、原生 WebView                     |

- [作业展示与开机启动](#作业展示与开机启动)
- [网页运行](#网页运行)
- [Android 运行](#android-运行)
- [页面功能](#页面功能)
- [代码结构](#代码结构)
- [数据与计时](#数据与计时)
- [测试与构建](#测试与构建)
- [源码阅读与练习](#源码阅读与练习)
- [相关文档](#相关文档)

## 作业展示与开机启动

在线入口为 [StudySteady](https://studysteady.pages.dev)。当前部署链路如下。

```text
浏览器 / Android WebView
  → Cloudflare Pages
      ├─ 页面与静态资源
      └─ /api/v1/* → Pages 网关 → Cloudflare Tunnel
                                   → 本机 Express（127.0.0.1:3001）
                                       → 本机 SQLite 数据库
```

### 首次准备

- 安装 Node.js 22.12.0 或更新版本，在仓库根目录执行 `npm ci`。
- 安装 cloudflared。启动器支持 Windows 默认安装目录；使用其他目录时，可以通过 `CLOUDFLARED_PATH` 指定程序完整路径。
- 使用有权发布 `studysteady` Pages 项目的 Cloudflare 账号。首次运行或登录过期时，在自动打开的浏览器中完成登录与授权。

启动器当前绑定 Pages 项目 `studysteady` 和生产分支 `main`。配置位置为 [start-local-host.mjs](scripts/start-local-host.mjs)。

### 每次开机后展示

1. 连接网络，双击项目根目录的 [启动演示.cmd](启动演示.cmd)。
2. 等待窗口显示“演示已就绪”。需要授权时，按浏览器提示操作。
3. 打开 [StudySteady](https://studysteady.pages.dev)，登录账号并展示项目功能。手机和电脑都可以访问这个地址。
4. 展示期间保持电脑开机联网、启动窗口运行，并关闭自动睡眠。

也可以在项目目录的 PowerShell 中执行。

```powershell
npm.cmd run host:local
```

启动器会构建当前工作区的网页，启动或复用本机 3001 端口的后端，建立临时隧道，将新地址保存到 Pages 的 `BACKEND_ORIGIN`，然后发布到生产分支。临时隧道地址每次启动可能变化，启动器会自动处理，展示网址始终为 `https://studysteady.pages.dev`。每次启动都会发布当前工作区构建出的版本。

按 `Ctrl+C` 停止启动器，会关闭由它创建的后端和隧道。此前手动启动并被复用的后端，继续由原来的终端管理。电脑关机或隧道停止后，账号与在线同步需要等服务重新启动才可使用。

### 数据与启动问题

| 项目 | 位置或处理方法 |
| --- | --- |
| 默认数据库 | `server/data/studysteady.sqlite`，电脑重启后继续使用；可通过 `STUDYSTEADY_DB_PATH` 覆盖 |
| 浏览器本机数据 | IndexedDB，按游客与账号学习空间隔离 |
| 后端日志 | `.wrangler/local-host/backend.log`，启动器创建后端时记录 |
| 隧道日志 | `.wrangler/local-host/tunnel.log` |
| 找不到 cloudflared | 检查安装目录，或设置 `CLOUDFLARED_PATH` 后重新启动 |
| 提示启动器已经运行 | 使用原来的启动窗口，或在该窗口按 `Ctrl+C` 后重新启动 |
| Cloudflare 登录过期 | 在自动打开的浏览器中重新登录并授权 |
| 隧道或发布失败 | 查看窗口提示与日志，恢复网络后重新运行启动器 |

当前演示使用本机开发模式。用户名和密码登录可用，邮件进入本机开发收件箱，真实 SMTP 邮件服务尚未配置。数据库备份与恢复命令见下文，手动发布及转发配置见 [本机后端联调](DEPLOYMENT.md#14-cloudflare-pages-前端与本机后端联调)。

## 网页运行

环境要求：Node.js 22.12.0 或更新版本，`.nvmrc` 中指定了 22.12.0。

在仓库根目录执行：

```sh
npm ci
npm run dev
```

打开 `http://localhost:5173`。该命令同时启动网页和本机 API，首次访问使用空白游客空间；顶栏提供账号和演示入口。API 默认监听 `127.0.0.1:3001`，开发邮件只进入本机收件箱 `http://127.0.0.1:3002`。

服务参数见 [.env.example](.env.example)，示例需通过终端或服务管理器设置环境变量，不会自动加载。开发模式不需要外部邮件凭据。不要将开发收件箱暴露到网络。

自行配置服务器的生产模式时，先运行 `npm run build`，再配置 `NODE_ENV=production`、`MAIL_MODE=smtp` 和 SMTP 参数并运行 `npm start`。当前代码的生产模式会校验 SMTP 配置。Express 可同源提供 API 与构建后的网页，通过 HTTPS 反向代理访问。部署、环境变量、单实例 SQLite、备份恢复、定时维护及 Docker 的操作与验证范围见 [部署与运维手册](DEPLOYMENT.md)。

```sh
npm run db:backup -- ./backup.sqlite
npm run db:restore -- ./backup.sqlite ./restored.sqlite
```

备份使用 SQLite 在线备份接口，恢复到新的数据库文件。命令不会覆盖现有文件；切换到恢复后的文件前应停止服务并核对配置。

## Android 运行

`android-app/` 是独立的 uni-app Vue 3 CLI 工程，启动页用 `<web-view>` 加载 `https://studysteady.pages.dev/`。任务、日历、统计和计时由网页处理，uni-app 负责显示网页和调整原生窗口。

网页地址配置在 [index.vue](android-app/src/pages/index/index.vue) 的 `websiteUrl` 中。本地修改网页后，需要发布到该地址，再重新加载 App。当前工程在线加载网页，冷启动需要网络。

### 安装与编译

从仓库根目录进入 Android 工程：

```sh
cd android-app
npm ci
npm run build:app
```

`build:app` 生成 `android-app/dist/build/app/` 下的 App 资源。运行到手机和打包 APK 使用 HBuilderX。

在 `android-app/` 中还可以运行：

| 命令                                               | 用途                                     |
| -------------------------------------------------- | ---------------------------------------- |
| `npm run dev:app`                                | 开发编译 App 资源                        |
| `npm run build:h5`                               | 构建 H5，输出到 `dist/build/h5/`       |
| `npm run dev:h5 -- --host 127.0.0.1 --port 5174` | 在浏览器预览承载页，网页通过 iframe 加载 |

DCloud 编译包统一固定为 `3.0.0-5020620260917001`，完整依赖版本见 [package-lock.json](android-app/package-lock.json)。

### 运行到 Android 手机

1. 使用 HBuilderX App 开发版打开 `android-app/`。
2. 登录对应的 DCloud 账号，使用 [manifest.json](android-app/src/manifest.json) 中已有的 AppID。
3. 手机开启开发者选项和 USB 调试，连接电脑并允许调试；也可以使用 Android 模拟器。
4. 选择“运行 → 运行到手机或模拟器 → Android”，使用与编译器版本配套的标准运行基座。
5. 打开各页面，创建、编辑并完成一项任务；结束基座进程后重新打开，检查任务是否保留。

连接失败时，检查设备授权、驱动和 HBuilderX / ADB 连接；提示基座版本不一致时，更新配套基座。

### WebView 适配

[pages.json](android-app/src/pages.json) 注册一个启动页，导航栏设为自定义样式。网页内部的五个页面仍使用 Vue Router 切换。

[index.vue](android-app/src/pages/index/index.vue) 在 Android 沉浸式状态栏下读取状态栏高度，设置原生 WebView 的 `top`；`bottom` 固定为 `0px`，让内容铺满剩余区域。首次渲染前、回到前台和窗口尺寸变化时都会更新。原生逻辑通过 `APP-PLUS` 条件编译，H5 使用普通 iframe 布局。

壳层使用白色背景和深色状态栏文字。状态栏颜色随网页主题切换、原生文件桥接、返回键定制和离线缓存尚未实现。

2026-10-30 已在一台 Redmi 手机的标准基座上检查状态栏、滚动、输入、软键盘和前后台切换。独立 APK、多设备、完整任务操作、结束进程后的数据恢复和文件导入导出待验证。设备信息和操作记录见 [Android 验证记录](android-app/VERIFICATION.md)。

## 页面功能

| 路径           | 页面       | 功能                                                         |
| -------------- | ---------- | ------------------------------------------------------------ |
| `/`          | 学习总览   | 今日清单、周日期切换、项目进度、近期安排、逾期任务、专注计时 |
| `/projects`  | 项目与任务 | 项目和任务增删改查、搜索筛选、排序、列表与看板切换           |
| `/calendar`  | 学习日历   | 月份切换、按天查看和新建任务、修改截止日期                   |
| `/analytics` | 学习统计   | 7 / 30 天统计、专注柱图、完成率、活动热图、项目进度          |
| `/settings`  | 偏好设置   | 昵称、学习目标、专注时长、主题、JSON 备份恢复、清空数据      |

其他地址显示 404 页面。窄屏下从顶栏菜单打开导航；看板支持拖动任务卡，也可以通过状态选择器修改任务。弹窗支持 `Tab` / `Shift+Tab` 切换焦点、`Esc` 关闭。

## 代码结构

```text
src/
  main.js                 网页入口
  App.vue                 页面布局、主题、全局弹窗、计时器初始化
  router/index.js         网页路由，按需加载页面
  views/                  五个主页面和 404 页面
  stores/study.js         业务状态、数据操作、持久化、导入校验
  composables/
    useFocusTimer.js      共享专注计时器
  utils/date.js           本地日历日期处理
  data/demo.js            演示数据
  components/
    layout/               侧栏、顶栏
    dashboard/            周日期条、计时面板
    projects/             项目卡片、项目编辑器
    tasks/                任务列表、看板、筛选器、任务编辑器
    calendar/             月历网格
    analytics/            柱状图、完成率环、活动热图
    settings/             主题选择器
    ui/                   弹窗、确认框、提示等公共组件
  assets/styles.css       主题变量、全局布局、响应式样式
server/                   Express API、SQLite 和邮件服务
src/stores/localDatabase.js  按学习空间保存数据与待同步操作
public/                   静态文件和 SPA 路由回退配置
  _worker.js              Pages 同源 API 网关，转发到 BACKEND_ORIGIN
  _routes.json            Pages API 网关路由范围
tests/                    单元测试、浏览器流程测试
scripts/                  启动发布、契约生成、数据库维护和组件依赖检查
  start-local-host.mjs    一键启动本机后端、隧道和 Pages 发布
启动演示.cmd              Windows 演示启动入口
android-app/
  src/main.js             uni-app 入口
  src/App.vue             应用生命周期
  src/pages/index/
    index.vue             WebView 地址和 Android 状态栏适配
  src/pages.json          启动页配置
  src/manifest.json       应用信息、AppID、Android 联网权限
  vite.config.js          uni-app 编译配置
  VERIFICATION.md         Android 验证记录
```

两个工程各有 `package.json` 和锁文件。依赖与构建输出分别放在各自目录的 `node_modules/` 和 `dist/` 中。

## 数据与计时

### 状态管理

[study.js](src/stores/study.js) 用模块级 `reactive` 对象保存共享状态。所有页面调用 `useStudyStore()` 获取同一份数据。

| 数据         | 内容                                                             |
| ------------ | ---------------------------------------------------------------- |
| `projects` | 项目名称、描述、颜色、图标、分类、截止日期                       |
| `tasks`    | 标题、描述、所属项目、截止日期、优先级、状态、预计时长、完成时间 |
| `sessions` | 专注日期、时长、关联任务                                         |
| `settings` | 昵称、每日目标、专注时长、主题                                   |

任务状态为 `todo`、`in-progress`、`done`；优先级为 `high`、`medium`、`low`；主题为 `light`、`dark`、`system`。弹窗、提示和确认框放在 `ui` 中，仅用于当前界面。

以新建任务为例：

```text
TaskEditor 提交表单
  → saveTask() 校验并写入本地空间及待同步操作
  → 总览、项目、日历和统计随数据变化更新
  → 登录空间在联网后提交并拉取变化
```

任务、项目及设置通过 store 方法修改。删除项目会保留任务并解除项目关联；删除任务会保留已有专注记录并解除任务关联。

日期使用本地日历的 `YYYY-MM-DD`，创建和完成时间使用 ISO 时间戳。“逾期”按截止日期和当前状态计算，“今日完成”按 `completedAt` 统计。日期工具集中在 [date.js](src/utils/date.js)。

### 专注计时

[useFocusTimer.js](src/composables/useFocusTimer.js) 在 `App.vue` 中初始化，切换页面时继续计时。运行时记录截止时间戳，并用当前时间计算剩余秒数；暂停状态和计时进度会单独保存，刷新后恢复。

完成一轮专注后写入 `sessions`，按记录编号去重。导入、恢复演示或清空数据会重置计时器；空闲或暂停时修改专注时长，也会重置为新时长。

### 本地保存与备份

学习空间使用 IndexedDB 保存，游客、不同账号及演示身份分开存储。旧版 `studysteady:v1` 和 `studysteady-focus-v1` 在迁移成功后移除；迁移失败时保留原值，避免覆盖原始数据。设置页可导出当前空间备份；账号导入需要先预览并确认追加。

生产构建包含 Service Worker，首次联网加载并完成缓存后可离线重开；网页和 Android WebView 仍分别具有独立本地存储。Android HTTPS 离线冷启动尚需真机验证，不能以桌面浏览器结果替代。

## 测试与构建

以下命令在仓库根目录执行：

| 命令                 | 用途                             |
| -------------------- | -------------------------------- |
| `npm test`         | 运行本地数据层、服务端接口、邮件和计时等单元测试 |
| `npm run audit`    | 检查主页面数量和 Vue 组件可达性  |
| `npm run build`    | 构建网页到 `dist/`             |
| `npm run preview`  | 本地预览网页构建结果             |
| `npm run host:local` | 启动本机后端和隧道，自动更新 Pages 后端地址并发布网页 |
| `npm run test:e2e` | 运行 Playwright 浏览器流程测试   |
| `npm run test:fullstack` | 使用隔离数据库和两台模拟设备检查账号同步 |
| `npm run test:guest-import` | 检查游客备份追加导入 |
| `npm run test:clear-retry` | 检查清空结果丢失后的安全重试 |
| `npm run test:timer-handoff` | 检查两设备计时接续与提前结束 |
| `npm run test:timer-conflict` | 检查离线计时冲突候选与选择 |
| `npm run test:timer-new-round` | 检查两台设备离线各开一轮后的候选、选择与落败轮结算 |
| `npm run test:sync-retention` | 检查旧队列保留和过期游标恢复 |
| `npm run test:settings-recovery` | 检查账号重置后旧队列的导出、作为新数据导入与放弃清理 |
| `npm run test:delete-conflict` | 检查离线删除与另一台设备修改/删除的冲突选择 |
| `npm run test:offline` | 构建并检查离线重开和编辑 |
| `node tests/timer-pending.e2e.mjs` | 检查重连核对与待确认连接（约 90 秒） |
| `npm run api:contract` | 重新生成 `server/openapi.json` 机器可读契约；改动接口后必须执行并提交结果，`tests/contract.test.js` 会检查实现与契约漂移 |
| `npm run db:maintain` | 按保留期清理事件、过期操作结果、邮件令牌、过期演示实例等；支持 `-- --dry-run` 与 `-- --db <路径>` |

`db:maintain` 可配合 cron 定时执行，详见 [DEPLOYMENT.md](DEPLOYMENT.md)。备份/恢复使用上文的 `npm run db:backup` / `db:restore`。

浏览器测试首次使用前执行 `npx playwright install chromium`。在一个终端启动 `npm run dev`，再在另一个终端运行 `npm run test:e2e`。默认测试地址是 `http://127.0.0.1:5173`，可通过 `BASE_URL` 环境变量修改。

当前 Pages 部署通过 `_worker.js` 将同源 API 请求转发到本机 Express。`npm run preview` 用于预览静态构建，完整本地开发可运行 `npm run dev`。其他部署方式见 [DEPLOYMENT.md](DEPLOYMENT.md)。

已有测试结果和复现条件见 [网页验收记录](VERIFICATION.md)，App / H5 构建及真机检查见 [Android 验证记录](android-app/VERIFICATION.md)。

## 源码阅读与练习

阅读网页源码可以从 `src/main.js`、`src/router/index.js` 和 `src/App.vue` 开始，再看 `src/stores/study.js`。随后选择一个操作，结合表单组件、store 方法和对应页面追踪数据变化。

| 内容                     | 代码入口                                                                                                     |
| ------------------------ | ------------------------------------------------------------------------------------------------------------ |
| 表单、校验、组件通信     | [TaskEditor.vue](src/components/tasks/TaskEditor.vue)、[TaskFilters.vue](src/components/tasks/TaskFilters.vue) |
| 计算属性、筛选、URL 参数 | [ProjectsView.vue](src/views/ProjectsView.vue)、[AnalyticsView.vue](src/views/AnalyticsView.vue)               |
| 生命周期、焦点、键盘操作 | [BaseModal.vue](src/components/ui/BaseModal.vue)                                                              |
| 组合式函数、计时恢复     | [useFocusTimer.js](src/composables/useFocusTimer.js)                                                          |
| 主题、响应式布局         | [styles.css](src/assets/styles.css)、[ThemePicker.vue](src/components/settings/ThemePicker.vue)                |
| uni-app 页面与条件编译   | [pages.json](android-app/src/pages.json)、[index.vue](android-app/src/pages/index/index.vue)                   |

项目筛选与 URL 的 `project` 参数双向同步。`search`、`status` 从 URL 读取，页面内修改这两项时只更新本地筛选；顶栏搜索会跳转到带 `search` 参数的项目页。

练习可以从调整主题变量开始，再尝试为任务增加标签字段，或新增 `/review` 每周复盘页。修改数据字段时，同时检查保存、导入校验、表单和展示组件；完成后检查刷新恢复和其他页面的统计。

## 相关文档

- [Express 后端需求文档](BACKEND_REQUIREMENTS.md)：已确认需求、离线与多账号设计、API 草案、待定事项和验收场景
- [后端收尾工作计划](BACKEND_WORKPLAN.md)：剩余工作包、文件所有权、并行规范与接口规格
- [后端验收矩阵](BACKEND_ACCEPTANCE_MATRIX.md)：AC-01～AC-42 的逐条实现位置、自动证据、状态与缺口
- [API 设计讨论稿](API_DESIGN.md)：公共约定、账号和演示范围、版本与重试、冲突处理及同步流程
- [当前 API 契约](server/openapi.json)：由 `npm run api:contract` 从实现生成、并逐操作描述参数与 problem+json 响应的 OpenAPI 3.0 契约；接口变更后重跑生成器，`tests/contract.test.js` 会拦截未同步的改动
- [全栈接入进度](IMPLEMENTATION_STATUS.md)：自动验证范围和已知未完成项
- [部署与运维手册](DEPLOYMENT.md)：HTTPS 反向代理、环境变量、单实例 SQLite、备份恢复、定时维护与 Docker
- [设计说明](DESIGN_NOTES.md)：页面设计与交互
- [Vue 知识点索引](VUE_COVERAGE.md)：知识点与代码位置
- [课堂讲解与答辩准备](课堂讲解与答辩准备.md)：讲稿、演示步骤和问答
- [路由与功能组件重点讲解](路由与功能组件重点讲解.md)：路由、组件通信和任务操作
- [网页验收记录](VERIFICATION.md)、[Android 验证记录](android-app/VERIFICATION.md)：各次检查结果
- uni-app 官方文档：[Vue 3 CLI 工程](https://uniapp.dcloud.net.cn/quickstart-cli.html)、[web-view 组件](https://uniapp.dcloud.net.cn/component/web-view.html)、[App 真机运行](https://uniapp.dcloud.net.cn/tutorial/run/run-app.html)

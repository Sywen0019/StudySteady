# StudySteady 部署与运维手册

- 适用版本：2026-11-14 之后的后端（Express 5 + SQLite，Node.js 22.12.0+）
- 面向：单实例部署。当前设计**不支持多实例并发写同一个 SQLite 文件**。
- 相关文件：[server/index.js](server/index.js)、[server/app.js](server/app.js)、[server/maintenance.js](server/maintenance.js)、[server/hardening.js](server/hardening.js)、[scripts/maintain.mjs](scripts/maintain.mjs)、[.env.example](.env.example)、[Dockerfile](Dockerfile)

> 本文只描述已验证过的能力。Docker 部分**没有在真实 Docker 中实测**（开发机未安装 Docker），首次使用请先在目标机器上 `docker build` 验证。

## 1. 架构与限制

| 项 | 说明 |
| --- | --- |
| 进程 | 单个 Node 进程同时提供 `/api/v1` 与 `dist/` 静态资源；前后端必须同源 |
| 数据库 | 单个 SQLite 文件（WAL 模式），`STUDYSTEADY_DB_PATH` 指定 |
| 会话 | HttpOnly 设备 Cookie；`NODE_ENV=production` 时带 `Secure`，因此**必须走 HTTPS** |
| 反向代理 | 由 `TRUST_PROXY` 决定是否信任 `X-Forwarded-For/Proto`；配错会让限流把所有请求算成同一个 IP，或让 `Secure` Cookie 不生效 |
| 定时任务 | 进程内每小时清理一次保留期数据；`npm run db:maintain` 可另行定时补跑 |

**单实例约束**：SQLite 的写锁由文件承载，多个进程/容器挂同一个数据库卷会产生 `SQLITE_BUSY` 甚至损坏风险。要扩容请先换成支持并发的数据库；当前版本只能垂直扩容（更大磁盘、更快 IO）。

## 2. 环境变量

| 变量 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- |
| `NODE_ENV` | 生产必填 | — | 设为 `production`：启用 Secure Cookie、HSTS，并触发生产配置校验 |
| `PORT` | 否 | `3001` | 监听端口 |
| `HOST` | 否 | `127.0.0.1` | 本机直连保持 127.0.0.1；容器内或只被本机反向代理访问时才用 `0.0.0.0`（容器必须用 0.0.0.0） |
| `STUDYSTEADY_DB_PATH` | 生产必填 | `server/data/studysteady.sqlite` | 指向持久卷，例如 `/data/studysteady.sqlite` |
| `APP_PUBLIC_URL` | 生产必填 | `http://127.0.0.1:5173` | 邮件里验证/重设链接的站点地址，生产必须是 `https://` 且不带结尾斜杠 |
| `TRUST_PROXY` | 生产建议填 | 空（= 不信任代理） | `1`（单层 Nginx）、`loopback`、`true`，或 IP/CIDR 列表；写错会在启动时报错 |
| `RETENTION_DAYS` | 否 | `90` | **只影响** `db:maintain`：事件日志与操作结果的保留天数 |
| `MAIL_MODE` | 生产必填 | `smtp` | 生产只能是 `smtp`；`local` 是开发收件箱 |
| `SMTP_HOST` `SMTP_PORT` `SMTP_USER` `SMTP_PASSWORD` `SMTP_FROM` | 生产必填 | — | 缺任意一项或 `SMTP_FROM` 使用 `@localhost`、`@example.com` 等开发地址时启动失败 |
| `DEV_MAILBOX_PORT` | 否 | `3002` | 仅开发收件箱使用 |

密钥只放在服务器上的 `.env`（权限 `600`，属主为运行用户）或密钥管理服务里；不要写进仓库、镜像层或日志。

## 3. HTTPS 反向代理（Nginx）

应用本身只监听 HTTP，TLS 由反向代理终止。示例：

```nginx
server {
  listen 80;
  server_name study.example.com;
  return 301 https://$host$request_uri;
}

server {
  listen 443 ssl;
  # nginx ≥ 1.25.1 用 `http2 on;`；更早的版本写成 `listen 443 ssl http2;`
  server_name study.example.com;

  ssl_certificate     /etc/letsencrypt/live/study.example.com/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/study.example.com/privkey.pem;

  # 导入接口允许 6 MB JSON，前端还有 base64 余量
  client_max_body_size 8m;

  location / {
    proxy_pass http://127.0.0.1:3001;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 60s;
    proxy_send_timeout 60s;
  }
}
```

要点：

1. `proxy_set_header Host $host` 必须保留：服务端对写请求校验 `Origin` 与 `Host` 同源，缺失会被 `403 ORIGIN_REJECTED` 拒绝。
2. `X-Forwarded-For` + `TRUST_PROXY=1` 才能让 `req.ip` 是真实客户端；否则登录限流（15 分钟内按 IP + 用户名）会误伤所有用户。
3. `X-Forwarded-Proto` + `TRUST_PROXY` 才能让 Express 认为请求是 HTTPS，`Secure` Cookie 才会下发。不配代理信任时，生产环境登录会“成功但立刻掉登录”。
4. HSTS 由应用在 `NODE_ENV=production` 时下发（`max-age=31536000; includeSubDomains`）；不要在 Nginx 重复添加 `preload`，除非确认所有子域都强制 HTTPS。

## 4. 首次部署（systemd 示例）

```bash
# 1) 准备运行用户与目录
sudo useradd --system --home /srv/studysteady --shell /usr/sbin/nologin studysteady
sudo mkdir -p /srv/studysteady /data
sudo chown -R studysteady:studysteady /srv/studysteady /data

# 2) 取代码（或解压发布包）
sudo -u studysteady git clone <仓库地址> /srv/studysteady
cd /srv/studysteady

# 3) 装依赖：构建前端需要 devDependencies，运行只需要生产依赖
sudo -u studysteady npm ci
sudo -u studysteady npm run build
sudo -u studysteady npm prune --omit=dev

# 4) 写配置：从模板复制并收紧权限（600），再按第 2 节填写
sudo -u studysteady cp .env.example /srv/studysteady/.env
sudo -u studysteady chmod 600 /srv/studysteady/.env
sudo -u studysteady "${EDITOR:-vi}" /srv/studysteady/.env
```

`/etc/systemd/system/studysteady.service`：

```ini
[Unit]
Description=StudySteady 后端
After=network.target

[Service]
Type=simple
User=studysteady
WorkingDirectory=/srv/studysteady
EnvironmentFile=/srv/studysteady/.env
Environment=NODE_ENV=production
Environment=STUDYSTEADY_DB_PATH=/data/studysteady.sqlite
ExecStart=/usr/bin/node server/index.js
Restart=on-failure
RestartSec=5
# SQLite 需要稳定文件系统；限制写盘优先级，避免 WAL 被 iowait 拖住
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now studysteady
journalctl -u studysteady -n 50 --no-pager
```

启动顺序：读取环境变量 → `assertProductionConfig`（缺项直接退出）→ 打开数据库并**在执行迁移的同一次启动里完成** → 监听端口。迁移是幂等的，重复启动不会重复执行。

## 5. 单实例 SQLite 与持久卷

- 数据库文件、`-wal`、`-shm` 三个文件必须在**同一块本地磁盘**上；不要放在 NFS/SMB/对象存储挂载上。
- 目录与文件属主必须是运行用户；SQLite 需要对目录有写权限才能创建 `-wal`/`-shm`。
- 只允许一个进程写入。多标签页、多浏览器没问题（都是同一个服务进程）；不要让两个容器/两个 systemd 服务指向同一文件。
- 磁盘建议留出数据库大小 3 倍以上空间：WAL 会临时膨胀，`VACUUM` 需要额外空间。
- 不要把数据库放进 `dist/` 或 Web 根目录，避免被静态服务读出去。

## 6. 备份与恢复

备份使用 `better-sqlite3` 的在线备份 API，可在服务运行时执行：

```bash
# 备份到新文件（不会覆盖已有文件）
sudo -u studysteady env STUDYSTEADY_DB_PATH=/data/studysteady.sqlite \
  npm run db:backup -- /data/backup/studysteady-$(date +%F-%H%M).sqlite

# 恢复到新文件（同样不覆盖已有文件）
sudo -u studysteady npm run db:restore -- /data/backup/studysteady-2026-11-14-0300.sqlite /data/studysteady.restored.sqlite
```

恢复步骤：

1. 停服：`sudo systemctl stop studysteady`。
2. 把现有数据库改名留档（`studysteady.sqlite` → `studysteady.sqlite.before-restore`），同时移走 `-wal`/`-shm`。
3. 用 `db:restore` 生成新文件，或直接把备份文件复制成 `/data/studysteady.sqlite`。
4. 调整属主：`chown studysteady:studysteady`。
5. 先验证再上线：`STUDYSTEADY_DB_PATH=/data/studysteady.sqlite node scripts/maintain.mjs --dry-run` 应当成功输出 JSON 摘要。
6. 启动服务，按第 8 节做健康检查；确认无异常后再删除旧文件。

建议：每日全量备份 + 保留 7 天；备份文件放到另一台机器或对象存储，并定期抽查恢复（恢复到临时文件后跑一次 `--dry-run`）。

## 7. 数据维护定时任务

`npm run db:maintain` 执行一次清理并输出 JSON 摘要：

```bash
node scripts/maintain.mjs --dry-run            # 只统计不写，先看清会删什么
node scripts/maintain.mjs                      # 真正清理
node scripts/maintain.mjs --db /data/studysteady.sqlite
RETENTION_DAYS=180 node scripts/maintain.mjs   # 临时放宽事件/操作结果保留期
```

清理内容与保留期：

| 项目 | 保留期 | 动作 |
| --- | --- | --- |
| `events` + `event_retention` | 90 天（`RETENTION_DAYS`） | 先记水位再删事件，旧游标改返回 410 |
| `operations` 幂等响应 | 90 天 | 清空正文并标记 `result_expired`，重放返回 410 |
| `mail_tokens` / `import_previews` / `demo_codes` | 到期时间 | 直接删除 |
| `demo_experiences` | 7 天未活跃 | 连带两个演示账号的空间、记录、事件、操作、冲突、授权、设备活跃记录一起回收 |
| `conflicts` | 已解决 30 天 | 置 `expired` 并清空候选内容（见 Q-06 取舍，行保留以返回 410） |
| `timer_conflicts` | 已解决 30 天 | 同上；表不存在时自动跳过 |
| `grants` | 撤销 90 天 | 连同退出幂等记录一起删除 |
| `devices` | 90 天无授权、无活跃记录 | 回收孤儿设备（设备 Cookie 有效期 90 天） |

定时任务示例（每天 03:17，输出追加到日志）：

```cron
17 3 * * * cd /srv/studysteady && STUDYSTEADY_DB_PATH=/data/studysteady.sqlite /usr/bin/node scripts/maintain.mjs >> /var/log/studysteady-maintain.log 2>&1
```

systemd timer 版本：

```ini
# /etc/systemd/system/studysteady-maintain.service
[Unit]
Description=StudySteady 数据维护
[Service]
Type=oneshot
User=studysteady
WorkingDirectory=/srv/studysteady
Environment=STUDYSTEADY_DB_PATH=/data/studysteady.sqlite
ExecStart=/usr/bin/node scripts/maintain.mjs
```

```ini
# /etc/systemd/system/studysteady-maintain.timer
[Unit]
Description=每天执行 StudySteady 数据维护
[Timer]
OnCalendar=*-*-* 03:17:00
Persistent=true
[Install]
WantedBy=timers.target
```

`sudo systemctl enable --now studysteady-maintain.timer`。

说明：服务进程自身也有每小时一次的内存内清理；定时任务是补跑与可观测的兜底。两者幂等，同时运行不会重复删除，但都会短暂持有写锁，建议放在低峰期。第一次上线前先跑一次 `--dry-run` 并保留输出。

## 8. 健康检查

用 `GET /api/v1/auth/session`（不需要认证，无 Cookie 时返回 `{"data":[]}`）：

```bash
curl -fsS -o /dev/null -w '%{http_code}\n' https://study.example.com/api/v1/auth/session
curl -fsS https://study.example.com/api/v1/auth/session
```

- 判定：HTTP 200 且 JSON 含 `data` 数组即健康；连接超时、5xx、或返回非 JSON 视为不健康。
- 不要用 `/api/v1/auth/me` 做探活：它需要设备授权，未登录必然是 403。
- 不要只用 `/` 探活：它依赖 `dist/` 是否存在，会把“前端没构建”误判成“服务挂了”。
- 建议间隔 30 秒、连续 3 次失败再告警，避免重启瞬间误报。
- 该接口不写库、不加锁，可以放心高频调用。

## 9. 静态托管（Netlify 等）只能跑前端

前端的 API 调用是**相对路径** `/api/v1/...` 且 `credentials: "same-origin"`，服务端还会校验写请求的 `Origin` 与 `Host` 同源。因此：

- Netlify / Vercel / GitHub Pages 只能托管**纯前端静态站点**（例如不含账号功能的展示版），不能把 API 放在另一个域名下直接对接。
- 要让前后端分域，需要额外改造：跨域 CORS 白名单、`SameSite=None; Secure` Cookie、`Origin` 校验策略和 CSRF 防护。当前版本**没有**这些改造，不要以为加个代理配置就能用。
- 正式部署的做法：同一个域名，Nginx 把 `/` 转发给 Node（Node 自己发 `dist/`），或 Nginx 直接 `root /srv/studysteady/dist` + `location /api/v1 { proxy_pass ... }`。后者记得保留 `Host` 头并给 SPA 配 `try_files $uri /index.html`。

## 10. 升级与迁移顺序

迁移只追加（新表 / 新列，SQL 可重复执行），所以：

1. **先备份**：`npm run db:backup -- /data/backup/pre-upgrade-....sqlite`。
2. 停服：`systemctl stop studysteady`（单实例，不做滚动更新）。
3. 拉取代码，`npm ci` → `npm run build` → `npm prune --omit=dev`。
4. 启动：迁移在启动事务里自动执行；若迁移失败进程会退出，日志里能看到表名。
5. 验证：第 8 节健康检查 + 打开页面登录一次 + `node scripts/maintain.mjs --dry-run`。
6. 若新版本改过接口，确认 `server/openapi.json` 与代码同步（`npm run api:contract`）。

回滚：迁移只新增表和列，旧代码通常能直接跑在新库上，可以先把旧代码部署回去；但**已删除的数据（保留期清理、演示实例回收）无法回滚**，需要从备份恢复。降级前同样先备份当前库。

## 11. 故障恢复

| 现象 | 常见原因 | 处理 |
| --- | --- | --- |
| 启动即退出，日志“生产环境缺少 SMTP_*”/“不能使用开发邮箱” | 生产配置校验生效 | 按第 2 节补齐；确实要临时绕过只能改回 `NODE_ENV`，但那会关掉 Secure Cookie，不要在生产这么做 |
| 登录成功但立刻掉登录 | 缺 `TRUST_PROXY`，Express 不认 HTTPS | 设 `TRUST_PROXY=1`（或正确的代理层数）后重启 |
| 登录/注册频繁 `429 RATE_LIMITED` | 未信任代理，所有人共用代理 IP | 同上；确认 `X-Forwarded-For` 已由代理写入 |
| 写请求 `403 ORIGIN_REJECTED` | 代理丢了 `Host` 头，或前端与 API 不同源 | 恢复 `proxy_set_header Host $host`；不要跨域部署 |
| `SQLITE_BUSY` / 请求超时 | 有第二个进程在写，或磁盘慢 | 确认只有一个实例指向该文件；检查 `busy_timeout`（代码内 5 秒）；必要时错开维护任务 |
| 磁盘写满 `SQLITE_FULL` | WAL 膨胀或备份占用 | 清理旧备份，重启服务让 WAL 回卷；留足 3 倍空间 |
| 数据库文件损坏 | 非本地文件系统、断电、双写 | 停服，用最近备份按第 6 节恢复；不要手工删 `-wal` 后继续写入 |
| 演示账号突然全部 `410 DEMO_EXPIRED` | 演示实例 7 天未活跃被回收 | 重新创建演示体验；这是预期行为，展台场景请定期打开一次 |
| 同步返回 `410 SYNC_CURSOR_EXPIRED` | 事件日志超过保留期被清理 | 客户端应重新取快照；若希望保留更久，调大 `RETENTION_DAYS` 并加大磁盘 |
| 维护任务报“数据库结构不完整” | 指向了未迁移的库 | 先启动一次服务完成迁移，或核对 `STUDYSTEADY_DB_PATH` |

排查入口：`journalctl -u studysteady -f`（systemd）或容器日志；`node scripts/maintain.mjs --dry-run` 可在不写库的前提下确认数据库可读、结构完整。日志里不会出现密码或完整学习内容，若发现类似内容应按 NFR-03 视为缺陷处理。

## 12. Docker（未实测）

`Dockerfile` 与 `.dockerignore` 已提供，但**本机没有 Docker，未执行过 `docker build`/`docker run`**，首次使用请在目标机器验证：

```bash
# 前端必须在宿主机或 CI 里先构建（vite 在 devDependencies，镜像内只用 --omit=dev）
npm ci && npm run build

docker build -t studysteady:local .
docker run -d --name studysteady \
  -p 127.0.0.1:3001:3001 \
  -v /srv/studysteady/data:/data \
  --env-file /srv/studysteady/.env \
  studysteady:local
```

镜像要点：`node:22-bookworm-slim`；better-sqlite3 在构建阶段准备 `python3/make/g++`；`npm ci --omit=dev`；非 root 用户 `node`；`/data` 为数据卷；`NODE_ENV=production`、`HOST=0.0.0.0`、`EXPOSE 3001`。容器内必须把 `STUDYSTEADY_DB_PATH` 指到 `/data` 下，否则重启即丢数据。

## 13. 上线检查清单

- [ ] `NODE_ENV=production`，`MAIL_MODE=smtp`，五个 SMTP 变量齐全且发件域真实
- [ ] `APP_PUBLIC_URL` 是 https 绝对地址
- [ ] `TRUST_PROXY` 与实际代理层数一致
- [ ] 全站 HTTPS，HSTS 生效，HTTP 自动跳转
- [ ] `STUDYSTEADY_DB_PATH` 在持久卷上，属主正确，目录可写
- [ ] `.env` 权限 600，未进入仓库或镜像层
- [ ] 备份任务已配置并抽查过一次恢复
- [ ] `db:maintain` 定时任务已配置，且已跑过 `--dry-run`
- [ ] 健康检查接 `GET /api/v1/auth/session`
- [ ] 只有一份进程指向该数据库，且 Nginx 保留 `Host` 头

## 14. Cloudflare Pages 前端与本机后端联调

日常展示可以双击项目根目录的 `启动演示.cmd`，或在项目目录运行 `npm run host:local`。启动器会确认 Cloudflare 登录、构建网页、启动或复用本机 3001 端口的后端、建立临时隧道、自动更新 Pages 的 `BACKEND_ORIGIN` 并发布到 `studysteady` 的 `main` 分支。登录失效时会打开浏览器请求授权。公网展示地址固定为 `https://studysteady.pages.dev`。

启动器使用已安装的 cloudflared，支持其 Windows 默认安装目录，也可以用 `CLOUDFLARED_PATH` 指定完整路径。地址通过 Wrangler 的 Pages secret 命令保存，Cloudflare 控制台中会显示为密钥。启动状态与日志在已忽略的 `.wrangler/local-host/` 中。保持启动窗口打开，按 Ctrl+C 会停止本启动器创建的服务；此前手动启动且被复用的后端由原窗口管理。此流程使用本机开发模式，数据库默认保存在 `server/data/studysteady.sqlite`。

以下为手动配置流程。

此模式使用 Pages 托管网页，由本机 Express 保存 SQLite 数据。`public/_worker.js` 在构建时复制到 `dist/`，处理 `/api` 和 `/api/*` 的同源转发，其他资源由 Pages 静态托管。网页继续请求自身域名下的 `/api/v1`。网关先验证浏览器 Origin，再改为上游 Origin，以匹配 Express 的来源校验，并保留 Cookie、账号、数据代次、幂等键和版本检查头。API 响应设置 `Cache-Control: no-store`。

在本机项目目录分别打开两个终端运行：

```powershell
npm.cmd run dev:server
```

```powershell
cloudflared tunnel --url http://127.0.0.1:3001
```

先访问生成的 HTTPS 隧道地址加 `/api/v1/auth/session`，确认返回 200 和 `data` 数组。

然后在 Cloudflare 控制台打开 Workers & Pages，选择已有的 StudySteady Pages 项目，在 Settings 的 Variables and Secrets 中添加生产环境变量 `BACKEND_ORIGIN`，值为这次隧道的 HTTPS 根地址，例如 `https://随机名称.trycloudflare.com`，不添加 `/api` 路径。保存后重新部署，使变量对新版 Worker 生效。

在本机运行 `npm run build`。Direct Upload 项目可以在 Create a new deployment 中上传 `dist/` 的内容或对应 ZIP，`index.html`、`_worker.js` 和 `_routes.json` 应位于发布包根目录。Git 集成项目可在同步源码后触发构建，构建命令为 `npm run build`，输出目录为 `dist`。也可以使用 Wrangler 发布已有项目：

```powershell
npx.cmd wrangler login
npx.cmd wrangler pages deploy dist --project-name studysteady
```

命令中的项目名应以控制台现有项目为准，选择该项目的生产分支进行正式发布。避免新建另一个站点导致浏览器本机数据使用不同来源空间。

部署后访问原 Pages 域名的 `/api/v1/auth/session`，确认返回 JSON。再验证注册、登录后刷新、创建任务及另一浏览器同步。缺少或填错 `BACKEND_ORIGIN` 时网关返回 503，隧道不可达时返回 502。

Quick Tunnel 面向开发联调，每次重新启动会更换域名。更换后更新 Pages 环境变量并重新部署，SQLite 文件仍在电脑的 `server/data/studysteady.sqlite`。电脑和两个进程需持续运行。此命令使用开发模式和本机开发收件箱；SMTP 可选化与生产模式配置应单独完成后验收。

参考 [Pages Advanced mode](https://developers.cloudflare.com/pages/functions/advanced-mode/)、[Direct Upload](https://developers.cloudflare.com/pages/get-started/direct-upload/) 和 [Quick Tunnels](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/)。

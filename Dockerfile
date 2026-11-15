# StudySteady 生产镜像（Express + SQLite + 已构建的前端）
#
# ⚠️ 未在 Docker 中实测：开发机没有 Docker，本文件没有执行过 docker build / docker run。
# 首次使用请先在目标机器验证：
#   npm ci && npm run build          # 前端必须在宿主机或 CI 构建（vite 在 devDependencies）
#   docker build -t studysteady:local .
#   curl -fsS http://127.0.0.1:3001/api/v1/auth/session   # 期望 {"data":[]}
#
# 说明：
# - 运行阶段只用 npm ci --omit=dev，所以 dist/ 必须提前构建好并随构建上下文带入（.dockerignore 不排除它）；
# - better-sqlite3 优先下载预编译二进制，构建阶段仍准备 python3/make/g++ 作为回退；
# - 数据库固定放在 /data 卷上，容器重建不会丢数据；不要把 SQLite 放在镜像层或网络卷。

FROM node:22-bookworm-slim AS dependencies
WORKDIR /app
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production \
    PORT=3001 \
    HOST=0.0.0.0 \
    STUDYSTEADY_DB_PATH=/data/studysteady.sqlite
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY . .
RUN mkdir -p /data && chown -R node:node /data
USER node
VOLUME ["/data"]
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3001)+'/api/v1/auth/session').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server/index.js"]

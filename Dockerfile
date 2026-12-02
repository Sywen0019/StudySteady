ARG BASE_REGISTRY=docker.io/library
FROM ${BASE_REGISTRY}/node:22-bookworm-slim AS frontend
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY index.html vite.config.js ./
COPY public ./public
COPY src ./src
RUN npm run build

FROM ghcr.io/astral-sh/uv:0.11.31 AS uv
FROM ${BASE_REGISTRY}/python:3.12-slim-bookworm AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3001 \
    HOST=0.0.0.0 \
    STUDYSTEADY_DB_PATH=/data/studysteady.sqlite \
    PYTHONUNBUFFERED=1 \
    UV_LINK_MODE=copy
COPY --from=uv /uv /usr/local/bin/uv
COPY pyproject.toml uv.lock ./
RUN uv sync --locked --no-dev --no-python-downloads \
 && useradd --system --uid 10001 --create-home studysteady \
 && mkdir /data \
 && chown studysteady:studysteady /data
COPY server ./server
COPY src/data/demo-content.json ./src/data/demo-content.json
COPY --from=frontend /app/dist ./dist
USER studysteady
VOLUME ["/data"]
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["/app/.venv/bin/python", "-c", "import os, urllib.request; urllib.request.urlopen('http://127.0.0.1:' + os.environ['PORT'] + '/api/v1/auth/session', timeout=4).close()"]
CMD ["/app/.venv/bin/python", "-m", "server", "serve"]

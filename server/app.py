import asyncio
import json
import logging
import os
from collections import Counter
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from urllib.parse import urlsplit

from fastapi import FastAPI
from fastapi.exceptions import RequestValidationError
from fastapi.openapi.utils import get_openapi
from fastapi.routing import APIRoute
from starlette.datastructures import Headers, MutableHeaders
from starlette.exceptions import HTTPException
from starlette.responses import FileResponse, PlainTextResponse
from starlette.routing import Match
from starlette.staticfiles import StaticFiles

from . import accounts, assistant, records, sync_conflicts, timers, transfer, briefs, brief_model, brief_sources
from .common import Problem, now_ms
from .config import BASE_HEADERS, client_address, production_config, proxy_networks
from .database import ROOT, database_path, migrate, open_database
from .http import API_PREFIX, ApiJSON, problem_response
from .mail import create_mailer
from .maintenance import run_maintenance


logger = logging.getLogger("uvicorn.error")
CONTRACT_PATH = Path(__file__).with_name("openapi.json")
ROUTERS = (accounts.router, records.router, timers.router, sync_conflicts.router, transfer.router, briefs.router, assistant.router)


def is_api(path):
    return path == "/api" or path.startswith("/api/")


def api_operations(app):
    schema = get_openapi(title=app.title, version=app.version, routes=app.routes)
    return [
        (method.upper(), path.removeprefix(API_PREFIX))
        for path, item in schema["paths"].items() if path.startswith(API_PREFIX + "/")
        for method in item
    ]


def accepts_html(headers):
    accept = headers.get("accept", "*/*")
    best = (-1, 0.0)
    for item in accept.split(","):
        mime, *attributes = item.strip().lower().split(";")
        specificity = {"text/html": 2, "text/*": 1, "*/*": 0}.get(mime.strip())
        if specificity is None:
            continue
        try:
            quality = next((float(part.strip()[2:]) for part in attributes if part.strip().startswith("q=")), 1.0)
        except ValueError:
            continue
        best = max(best, (specificity, quality))
    return best[1] > 0


class Frontend:
    def __init__(self, directory):
        self.directory = directory
        self.files = StaticFiles(directory=directory, check_dir=False)

    async def __call__(self, scope, receive, send):
        method, path = scope["method"], scope["path"]
        response = None
        if is_api(path):
            if method == "OPTIONS":
                allowed = []
                if path.startswith(API_PREFIX + "/"):
                    local_scope = {**scope, "path": path.removeprefix(API_PREFIX)}
                    for router in ROUTERS:
                        for route in router.routes:
                            if isinstance(route, APIRoute) and route.matches(local_scope)[0] is not Match.NONE:
                                for verb in route.methods:
                                    allowed.extend(("GET", "HEAD") if verb == "GET" else (verb,))
                if allowed:
                    options = ", ".join(dict.fromkeys(allowed))
                    response = PlainTextResponse(options, headers={"Allow": options})
            if response is None:
                response = ApiJSON(
                    {"type": "about:blank", "title": "接口不存在", "status": 404, "code": "NOT_FOUND"},
                    status_code=404, media_type="application/problem+json; charset=utf-8",
                )
        elif method in ("GET", "HEAD") and self.directory.is_dir():
            try:
                response = await self.files.get_response(self.files.get_path(scope), scope)
            except HTTPException as error:
                if error.status_code != 404:
                    raise
            index = self.directory / "index.html"
            if response is None and method == "GET" and accepts_html(Headers(scope=scope)) and index.is_file():
                response = FileResponse(index)
        if response is None:
            response = PlainTextResponse("页面不存在", status_code=404)
        await response(scope, receive, send)


def origin_matches(origin, host):
    try:
        url = urlsplit(origin)
        hostname, port = url.hostname, url.port
        if not hostname:
            return False
        if ":" in hostname:
            hostname = f"[{hostname}]"
        if port and (url.scheme, port) not in (("http", 80), ("https", 443)):
            hostname += f":{port}"
        return hostname == host
    except ValueError:
        return False


class RequestPolicy:
    def __init__(self, app, *, config):
        self.app = app
        self.trust = config.trust_proxy
        if isinstance(self.trust, (str, list)):
            self.trust = proxy_networks(self.trust)
        self.headers = {**BASE_HEADERS, "Cache-Control": "no-store"}
        if config.production:
            self.headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains"

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        headers = Headers(scope=scope)
        scope["studysteady.client"] = client_address(
            (scope.get("client") or (None,))[0], headers.get("x-forwarded-for"), self.trust,
        )
        api_head = False
        if is_api(scope["path"]):
            scope = scope.copy()
            raw_path = scope.get("raw_path")
            if raw_path:
                path = raw_path.decode("latin-1")
                # Express accepts one trailing slash and decodes IDs after matching.
                scope["path"] = path.removesuffix("/")
            if scope["method"] == "HEAD":
                api_head = True
                scope["method"] = "GET"

        async def send_with_headers(message):
            if message["type"] == "http.response.start":
                output = MutableHeaders(scope=message)
                output.update(self.headers)
            elif api_head and message["type"] == "http.response.body":
                message = {**message, "body": b""}
            await send(message)

        origin = headers.get("origin")
        if scope["method"] not in ("GET", "HEAD", "OPTIONS") and origin and not origin_matches(origin, headers.get("host")):
            response = problem_response(Problem(403, "ORIGIN_REJECTED", "请求来源不受信任"))
            await response(scope, receive, send_with_headers)
        else:
            await self.app(scope, receive, send_with_headers)


async def maintain_periodically(db):
    while True:
        await asyncio.sleep(3600)
        try:
            run_maintenance(db)
        except Exception:
            logger.exception("数据维护失败")


def create_app(*, db_path=None, dist_path=None, env=None, mailer=None):
    env = os.environ if env is None else env
    config = production_config(env)

    @asynccontextmanager
    async def lifespan(app):
        path = db_path or database_path(env)
        db = open_database(path)
        mail = None
        maintenance = None
        brief_bootstrap = None
        try:
            app.state.db = db
            app.state.cursor_secret = migrate(db)
            run_maintenance(db)
            app.state.mailer = mail = mailer if mailer is not None else create_mailer(env)
            if mail.url:
                logger.info("本地开发收件箱：%s", mail.url)
            maintenance = asyncio.create_task(maintain_periodically(db))
            if path != ":memory:" and env.get("NODE_ENV") != "test" and env.get("DEEPSEEK_API_KEY", "").strip():
                app.state.brief_preparing = True
                brief_bootstrap = asyncio.create_task(briefs.prepare_catalog(app, path))
            yield
        finally:
            for task in (maintenance, brief_bootstrap):
                if task is not None:
                    task.cancel()
                    with suppress(asyncio.CancelledError):
                        await task
            try:
                if mail is not None:
                    await asyncio.to_thread(mail.close)
            finally:
                db.close()

    spec = json.loads(CONTRACT_PATH.read_text(encoding="utf-8"))
    app = FastAPI(
        title=spec["info"]["title"], version=spec["info"]["version"],
        lifespan=lifespan, redoc_url=None, redirect_slashes=False,
    )
    app.state.production = config.production
    app.state.brief_model = brief_model.ModelClient(env)
    app.state.brief_search = brief_sources.DeepSeekSearch(env)
    app.state.brief_preparing = False
    app.state.public_url = config.public_url or (env.get("APP_PUBLIC_URL") or "http://127.0.0.1:5173").rstrip("/")
    app.state.attempts = {}
    app.state.attempts_swept = now_ms()
    app.add_middleware(RequestPolicy, config=config)
    for router in ROUTERS:
        app.include_router(router, prefix=API_PREFIX)
    declared = Counter((method.upper(), path) for path, item in spec["paths"].items() for method in item)
    actual = Counter(api_operations(app))
    registered = Counter(
        (method, route.path)
        for router in ROUTERS
        for route in router.routes if isinstance(route, APIRoute)
        for method in route.methods
    )
    if registered != declared or actual != declared:
        raise RuntimeError(
            f"API 契约不一致，缺少 {list((declared - actual).elements())}，"
            f"多出或重复 {list(((registered | actual) - declared).elements())}"
        )
    app.openapi = lambda: spec

    @app.exception_handler(Problem)
    async def handle_problem(_, error):
        return problem_response(error)

    @app.exception_handler(RequestValidationError)
    async def handle_validation(_, error):
        return problem_response(Problem(422, "VALIDATION_FAILED", "请求字段无效"))

    @app.exception_handler(UnicodeDecodeError)
    async def handle_invalid_path(_, error):
        return problem_response(Problem(400, "INTERNAL_ERROR", "路径参数编码无效"))

    @app.exception_handler(Exception)
    async def handle_error(request, error):
        if is_api(request.scope["path"]):
            response = problem_response(Problem(500, "INTERNAL_ERROR", "服务器错误"))
        else:
            response = PlainTextResponse("服务器暂时无法响应", status_code=500)
        response.headers.update(BASE_HEADERS)
        response.headers["Cache-Control"] = "no-store"
        if config.production:
            response.headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains"
        return response

    app.mount("/", Frontend(Path(dist_path) if dist_path is not None else ROOT / "dist"))
    return app

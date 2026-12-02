import json
from dataclasses import dataclass
from typing import Annotated
from urllib.parse import unquote

from fastapi import Depends, Request
from starlette.responses import JSONResponse, Response

from .common import DAY, Problem, digest, iso, now_ms, string_length, wire_json


API_PREFIX = "/api/v1"
MAX_BODY = 6 * 1024 * 1024
DEVICE_COOKIE = "studysteady_device"
ACTIVITY_SQL = (
    "INSERT INTO device_activity VALUES(?,?,?) ON CONFLICT(device_id,user_id) "
    "DO UPDATE SET last_seen=excluded.last_seen"
)


class ApiJSON(JSONResponse):
    media_type = "application/json; charset=utf-8"

    def render(self, content):
        return wire_json(content).encode("utf-8")


def problem_response(problem):
    title = str(problem)
    return ApiJSON(
        {
            "type": "about:blank",
            "title": "服务器错误" if problem.status == 500 else title,
            "status": problem.status,
            "code": problem.code,
            "detail": "请求暂时无法处理" if problem.status == 500 else title,
            **problem.fields,
        },
        status_code=problem.status,
        media_type="application/problem+json; charset=utf-8",
    )


def data_response(data, *, space=None, status=200, etag=None, **extra):
    content = {"data": data, **extra}
    if space is not None:
        content.setdefault("meta", {})["dataEpoch"] = space["epoch"]
    return ApiJSON(content, status_code=status, headers={"ETag": etag} if etag else None)


@dataclass
class ApiRequest:
    request: Request
    payload: dict | list | None
    device: dict | None = None
    user: dict | None = None
    grant: dict | None = None
    space: dict | None = None

    @property
    def body(self):
        return self.payload if isinstance(self.payload, dict) else {}

    @property
    def db(self):
        return self.request.app.state.db

    @property
    def headers(self):
        return self.request.headers

    def param(self, key):
        # API matching runs on the raw path so an encoded slash remains part of the ID.
        return unquote(self.request.path_params[key], errors="strict")

    def query(self, key):
        values = self.request.query_params.getlist(key)
        return values[0] if len(values) == 1 else values or None


async def read_request(request: Request):
    payload = None
    mime = request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
    if mime == "application/json":
        body = bytearray()
        async for chunk in request.stream():
            if len(body) + len(chunk) > MAX_BODY:
                raise Problem(413, "INTERNAL_ERROR", "请求正文过大")
            body.extend(chunk)
        if body:
            try:
                # JSON.parse uses IEEE-754 numbers and rejects nonstandard numeric literals.
                def invalid_constant(value):
                    raise ValueError(value)

                payload = json.loads(body.decode("utf-8-sig"), parse_int=float, parse_constant=invalid_constant)
                if not isinstance(payload, (dict, list)):
                    raise ValueError("expected object or array")
            except (ValueError, UnicodeError, RecursionError) as error:
                raise Problem(400, "INTERNAL_ERROR", "JSON 请求格式无效") from error
        else:
            payload = {}
    return ApiRequest(request, payload)


PublicRequest = Annotated[ApiRequest, Depends(read_request)]
# Depends 是 FastAPI 提供的功能。项目用它声明：`snapshot` 接收的 req 需要先由 authenticate 处理。

def find_device(req):
    # 用 Cookie 中令牌的摘要查找设备。
    token = req.request.cookies.get(DEVICE_COOKIE)
    if token:
        return req.db.one("SELECT * FROM devices WHERE token_hash=?", digest(token))
    return None


async def authenticate(req: PublicRequest):             # 处理的是后续访问受保护接口的请求
    device = find_device(req)                           # req 包含本次请求的信息，例如 Cookie、请求头和数据库连接
    if not device:
        raise Problem(401, "AUTH_REQUIRED", "请先登录")
    user_id = req.headers.get("X-Account-Id")
    if not user_id:
        raise Problem(400, "ACCOUNT_REQUIRED", "请选择账号")
    # 请求头选择账号，授权记录验证此设备是否仍可访问该账号。
    stamp = now_ms()
    grant = req.db.one(
        "SELECT * FROM grants WHERE device_id=? AND user_id=? AND revoked_at IS NULL AND last_seen>? AND created_at>?",
        device["id"], user_id, iso(stamp - 30 * DAY), iso(stamp - 90 * DAY),
    )
    if not grant:
        raise Problem(403, "ACCOUNT_NOT_AUTHORIZED", "该账号需要重新登录")
    user = req.db.one("SELECT id,username,kind,timezone FROM users WHERE id=?", user_id)
    if not user:
        raise Problem(403, "ACCOUNT_NOT_AUTHORIZED", "账号不可用")
    if user["kind"] == "demo":
        experience = req.db.one("SELECT * FROM demo_experiences WHERE user_a=? OR user_b=?", user_id, user_id)
        if not experience or experience["last_seen"] < iso(stamp - 7 * DAY):
            raise Problem(410, "DEMO_EXPIRED", "演示体验已过期")
        if experience["last_seen"] < iso(stamp - 300_000):
            req.db.run("UPDATE demo_experiences SET last_seen=? WHERE id=?", iso(stamp), experience["id"])
    # 将已验证的账号及其学习空间交给后续业务处理。
    req.device, req.user, req.grant = device, user, grant
    req.space = req.db.one("SELECT * FROM spaces WHERE id=?", user_id)
    return req


Authorized = Annotated[ApiRequest, Depends(authenticate)]


def require_model_account(req):
    if req.user["kind"] != "personal":
        raise Problem(403, "PERSONAL_ACCOUNT_REQUIRED", "请登录正式账号使用问答")


def limit_model_requests(req):
    state = req.request.app.state
    now = now_ms()
    cutoff = now - 15 * 60_000
    if state.attempts_swept <= cutoff:
        for key in [key for key, hits in state.attempts.items() if hits[-1] <= cutoff]:
            del state.attempts[key]
        state.attempts_swept = now
    key = ("model", req.user["id"])
    recent = [hit for hit in state.attempts.get(key, ()) if hit > cutoff]
    if len(recent) >= 60:
        raise Problem(429, "RATE_LIMITED", "问答请求过于频繁，请稍后再试")
    state.attempts[key] = [*recent, now]


def touch_device(req, stamp=None):
    stamp = stamp or iso()
    req.db.run("UPDATE grants SET last_seen=? WHERE id=?", stamp, req.grant["id"])
    req.db.run(ACTIVITY_SQL, req.device["id"], req.user["id"], stamp)


@dataclass
class WriteResult:
    body: dict | None = None
    status: int = 200
    etag: str | None = None


def write_data(data, space=None, *, status=200, etag=None, **extra):
    body = {"data": data, **extra}
    if space is not None:
        body.setdefault("meta", {})["dataEpoch"] = space["epoch"]
    return WriteResult(body, status, etag)


def write(action):
    """Commit the business action and its replayable result in the same transaction."""
    async def endpoint(req: Authorized):
        key = req.headers.get("Idempotency-Key")
        if not key or string_length(key) > 200:
            raise Problem(400, "IDEMPOTENCY_REQUIRED", "缺少有效操作编号")
        request = req.request
        origin_path = request.scope.get("raw_path", request.url.path.encode("utf-8")).decode("latin-1")
        query = request.scope["query_string"]
        if query:
            origin_path += "?" + query.decode("latin-1")
        data_epoch, match = req.headers.get("X-Data-Epoch"), req.headers.get("If-Match")
        fingerprint = digest(wire_json([request.method, origin_path, data_epoch, match, req.payload]))
        with req.db.transaction():
            space_id = req.space["id"]
            prior = req.db.one("SELECT * FROM operations WHERE space_id=? AND operation_id=?", space_id, key)
            if prior:
                if prior["fingerprint"] != fingerprint:
                    raise Problem(409, "IDEMPOTENCY_KEY_REUSED", "操作编号已用于其他请求")
                if prior["result_expired"]:
                    raise Problem(410, "OPERATION_RESULT_EXPIRED", "操作已执行，但原响应已过期；请重新同步核对", applied=True)
                result = WriteResult(json.loads(prior["body"]) if prior["body"] else None, prior["status"], prior["etag"])
            else:
                space = req.db.one("SELECT * FROM spaces WHERE id=?", space_id)
                if data_epoch != space["epoch"]:
                    raise Problem(409, "DATA_EPOCH_MISMATCH", "数据已重置，请重新同步")
                req.space = space
                result = action(req, space)
                req.db.run(
                    "INSERT INTO operations(space_id,operation_id,fingerprint,status,body,etag,created_at) VALUES(?,?,?,?,?,?,?)",
                    space_id, key, fingerprint, result.status,
                    wire_json(result.body) if result.body is not None else None, result.etag, iso(),
                )
        headers = {"ETag": result.etag} if result.etag else None
        if result.status == 204:
            return Response(status_code=204, headers=headers)
        return ApiJSON(result.body, status_code=result.status, headers=headers)

    endpoint.__name__ = action.__name__
    return endpoint


def etag(record):
    return '"{entity}-{id}-{epoch}-{revision}"'.format(**record)


def require_match(req, record):
    supplied = req.headers.get("If-Match")
    if not supplied:
        raise Problem(428, "VERSION_REQUIRED", "请提供数据版本")
    if not record or record["deleted"]:
        raise Problem(404, "NOT_FOUND", "数据不存在")
    if supplied != etag(record):
        raise Problem(412, "RESOURCE_VERSION_MISMATCH", "数据已在其他设备修改")

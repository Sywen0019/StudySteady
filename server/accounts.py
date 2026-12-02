import asyncio
import hashlib
import hmac
import json
import re
from secrets import token_hex, token_urlsafe

from fastapi import APIRouter, Depends
from starlette.responses import Response

from .common import DAY, Problem, digest, identifier, iso, js_string, new_epoch, now_ms, string_length, wire_json, zone
from .http import ACTIVITY_SQL, DEVICE_COOKIE, Authorized, PublicRequest, data_response, find_device, touch_device
from .records import active_timer
from .timers import process_departure


router = APIRouter(prefix="/auth")


async def rate_limit(req: PublicRequest):
    attempts = req.request.app.state.attempts
    remote = req.request.scope.get("studysteady.client")
    path = req.request.scope["path"]
    name = js_string(req.body.get("username") or req.body.get("email") or "").lower()
    personal, shared = (path, remote, name), (path, remote, None)
    stamp = now_ms()
    expires = stamp - 15 * 60_000
    recent = [hit for hit in attempts.get(personal, ()) if hit > expires]
    total = [hit for hit in attempts.get(shared, ()) if hit > expires]
    if len(recent) >= 10 or len(total) >= 100:
        raise Problem(429, "RATE_LIMITED", "操作过于频繁，请稍后重试")
    if stamp - req.request.app.state.attempts_swept >= 15 * 60_000:
        stale = [key for key, hits in attempts.items() if hits[-1] <= expires]
        for key in stale:
            del attempts[key]
        req.request.app.state.attempts_swept = stamp
    attempts[personal] = [*recent, stamp]
    attempts[shared] = [*total, stamp]


LIMIT = [Depends(rate_limit)]


def acquire_device(req):
    # Call inside the same transaction that grants access and rotates the token.
    device = find_device(req)
    token = token_urlsafe(32)
    # 这里的令牌（token）是一串随机生成的字符串登录成功后，服务器把它放进浏览器的 Cookie
    # 之后浏览器发送请求时带上 Cookie，服务器就能根据令牌找到对应的设备记录
    if device:
        req.db.run("UPDATE devices SET token_hash=? WHERE id=?", digest(token), device["id"])
        return device["id"], token
    device_id = identifier()
    req.db.run("INSERT INTO devices VALUES(?,?,?)", device_id, digest(token), iso())
    return device_id, token


def device_cookie(req, response, token):
    response.set_cookie(
        DEVICE_COOKIE, token, max_age=90 * 86400, expires=90 * 86400, httponly=True,
        samesite="lax", secure=req.request.app.state.production, path="/",
    )
    return response


def grant_user(db, device_id, user_id):
    stamp, grant_id = iso(), identifier()
    db.run("UPDATE grants SET revoked_at=? WHERE device_id=? AND user_id=? AND revoked_at IS NULL", stamp, device_id, user_id)
    db.run("INSERT INTO grants VALUES(?,?,?,?,?,NULL)", grant_id, device_id, user_id, stamp, stamp)
    db.run(ACTIVITY_SQL, device_id, user_id, stamp)
    return grant_id


def account(db, user):
    username = user["username"]
    if user["kind"] == "demo":
        experience = db.one("SELECT user_a,user_b FROM demo_experiences WHERE user_a=? OR user_b=?", user["id"], user["id"])
        if experience:
            username = "演示一" if experience["user_a"] == user["id"] else "演示二"
    return {"id": user["id"], "username": username, "kind": user["kind"] or "personal"}


def password_bytes(value):
    return value.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "replace").encode("utf-8")


async def password_hash(password, salt):
    # Node scrypt hashed the UTF-8 bytes of the hex salt text, not the decoded bytes.
    result = await asyncio.to_thread(hashlib.scrypt, password_bytes(password), salt=salt.encode(), n=16384, r=8, p=1, dklen=64)
    return result.hex()


def valid_password(password):
    return isinstance(password, str) and 12 <= string_length(password) <= 128


@router.post("/register", dependencies=LIMIT, status_code=201)
async def register(req: PublicRequest):
    username = js_string(req.body.get("username") or "").strip()
    password = req.body.get("password")
    if not re.fullmatch(r"[a-zA-Z0-9_]{3,32}", username) or not valid_password(password):
        raise Problem(422, "VALIDATION_FAILED", "用户名需为 3–32 位字母、数字或下划线；密码需为 12–128 位")
    salt, user_id = token_hex(16), identifier()# token_hex(16) 生成 16 字节的随机数据，再把它表示为 32 个十六进制字符;盐让相同密码在不同账号上通常得到不同结果
    hashed = await password_hash(password, salt)
    timezone = req.body.get("timeZone") or "Asia/Shanghai"
    zone(timezone)
    settings = {"name": username, "dailyGoal": 120, "focusMinutes": 25, "theme": "system", "revision": 1}
    with req.db.transaction():
        if req.db.one("SELECT 1 FROM users WHERE username=? COLLATE NOCASE", username):
            raise Problem(409, "USERNAME_EXISTS", "用户名已存在")
        device_id, token = acquire_device(req)
        req.db.run("INSERT INTO users(id,username,password,salt,timezone,created_at) VALUES(?,?,?,?,?,?)", user_id, username, hashed, salt, timezone, iso())
        req.db.run("INSERT INTO spaces(id,epoch) VALUES(?,?)", user_id, new_epoch())# 创建空间时，插入到 spaces.id 的值就是 user_id
        req.db.run("INSERT INTO records VALUES(?,?,?,?,?,0)", user_id, "settings", "settings", 1, wire_json(settings))
        grant_id = grant_user(req.db, device_id, user_id)
    response = data_response({"account": {"id": user_id, "username": username, "kind": "personal"}, "grantId": grant_id}, status=201)
    return device_cookie(req, response, token)


@router.post("/login", dependencies=LIMIT)
async def login(req: PublicRequest):
    username = js_string(req.body.get("username") or "").strip()
    user = req.db.one("SELECT * FROM users WHERE username=? COLLATE NOCASE AND kind='personal'", username)
    # 使用账号保存的盐计算口令哈希并校验登录凭据。
    hashed = await password_hash(js_string(req.body.get("password") or ""), user["salt"] if user else "0" * 32)
    if not user or not hmac.compare_digest(hashed, user["password"]):
        raise Problem(401, "INVALID_CREDENTIALS", "用户名或密码不正确")
    with req.db.transaction():
        fresh = req.db.one("SELECT password FROM users WHERE id=?", user["id"])
        if not fresh or fresh["password"] != user["password"]:
            raise Problem(401, "INVALID_CREDENTIALS", "用户名或密码不正确")
        # 在同一事务中更新设备令牌并授予该设备访问账号的权限。
        device_id, token = acquire_device(req)
        grant_id = grant_user(req.db, device_id, user["id"])
    return device_cookie(req, data_response({"account": account(req.db, user), "grantId": grant_id}), token)


@router.get("/session")
async def session(req: PublicRequest):
    device = find_device(req)
    if not device:
        return data_response([])
    stamp = now_ms()
    grants = req.db.all(
        "SELECT g.id grantId,u.id,u.username,u.kind FROM grants g JOIN users u ON u.id=g.user_id "
        "WHERE g.device_id=? AND g.revoked_at IS NULL AND g.last_seen>? AND g.created_at>?",
        device["id"], iso(stamp - 30 * DAY), iso(stamp - 90 * DAY),
    )
    return data_response([
        {"account": account(req.db, grant), "grantId": grant["grantId"]}
        for grant in grants if grant["kind"] != "demo" or req.db.one(
            "SELECT 1 FROM demo_experiences WHERE (user_a=? OR user_b=?) AND last_seen>?",
            grant["id"], grant["id"], iso(stamp - 7 * DAY),
        )
    ])


@router.get("/me")
async def me(req: Authorized):
    return data_response(account(req.db, req.user))


@router.get("/devices")
async def devices(req: Authorized):
    return data_response(req.db.all(
        "SELECT id,device_id AS deviceId,created_at AS createdAt,last_seen AS lastSeen FROM grants WHERE user_id=? AND revoked_at IS NULL",
        req.user["id"],
    ))


@router.delete("/devices/{id}", status_code=204)
async def revoke_device(req: Authorized):
    req.db.run("UPDATE grants SET revoked_at=? WHERE id=? AND user_id=? AND revoked_at IS NULL", iso(), req.param("id"), req.user["id"])
    return Response(status_code=204)


@router.post("/activity", status_code=204)
async def activity(req: Authorized):
    with req.db.transaction():
        touch_device(req)
    return Response(status_code=204)


def logout_grant(req, grant_id):
    device = find_device(req)
    if not device:
        raise Problem(401, "AUTH_REQUIRED", "设备会话已失效")
    grant = req.db.one("SELECT * FROM grants WHERE id=? AND device_id=?", grant_id if isinstance(grant_id, str) else None, device["id"])
    if not grant:
        raise Problem(404, "NOT_FOUND", "授权不存在")
    return device, grant


def revoke_grant(db, device, grant):
    db.run("UPDATE grants SET revoked_at=? WHERE id=?", iso(), grant["id"])
    db.run("DELETE FROM device_activity WHERE device_id=? AND user_id=?", device["id"], grant["user_id"])


def pending_logout(db, grant):
    space = db.one("SELECT * FROM spaces WHERE id=?", grant["user_id"])
    timer = active_timer(db, space) if space else None
    result = {"grantId": grant["id"], "revoked": bool(grant["revoked_at"]), "timerOutcome": "pending"}
    if timer:
        result["timerId"] = timer["id"]
    return result


@router.post("/logout")
async def logout(req: PublicRequest):
    db, body = req.db, req.body
    fingerprint = digest(wire_json(req.payload))
    with db.transaction():
        device, grant = logout_grant(req, body.get("grantId"))
        prior = db.one("SELECT * FROM logout_operations WHERE grant_id=?", grant["id"])
        if prior:
            if prior["fingerprint"] != fingerprint:
                raise Problem(409, "IDEMPOTENCY_KEY_REUSED", "退出操作内容已改变")
            return data_response(json.loads(prior["body"]))
        if grant["revoked_at"]:
            return data_response(pending_logout(db, grant))
        revoke_grant(db, device, grant)
        space = db.one("SELECT * FROM spaces WHERE id=?", grant["user_id"])
        outcome = {"timerOutcome": "none"}
        if space:
            try:
                with db.transaction():
                    outcome = process_departure(db, space, device["id"], body)
            except Exception:
                outcome = {"timerOutcome": "pending"}
        result = {"grantId": grant["id"], "revoked": True, "timerOutcome": outcome["timerOutcome"]}
        if outcome.get("timerId"):
            result["timerId"] = outcome["timerId"]
        db.run(
            "INSERT INTO logout_operations(grant_id,fingerprint,body,request) VALUES(?,?,?,?)",
            grant["id"], fingerprint, wire_json(result), wire_json(body),
        )
    return data_response(result)


@router.get("/logout-operations/{grantId}")
async def logout_status(req: PublicRequest):
    _, grant = logout_grant(req, req.param("grantId"))
    row = req.db.one("SELECT * FROM logout_operations WHERE grant_id=?", grant["id"])
    return data_response(json.loads(row["body"]) if row else {**pending_logout(req.db, grant), "pending": True})


def retry_logout_timer(db, space, device, request):
    timer_id = request.get("timerId")
    if not isinstance(timer_id, str) or not timer_id or timer_id == "none":
        return {"timerOutcome": "none"}
    active = active_timer(db, space)
    if not active:
        return {"timerOutcome": "none", "timerId": timer_id}
    if active["id"] != timer_id:
        return {"timerOutcome": "none", "timerId": timer_id, "activeTimerId": active["id"], "changed": True}
    return {key: value for key, value in process_departure(db, space, device["id"], request, allow_stale=True).items() if value is not None}


@router.post("/logout-operations/{grantId}/retry")
async def retry_logout(req: PublicRequest):
    db = req.db
    with db.transaction():
        device, grant = logout_grant(req, req.param("grantId"))
        row = db.one("SELECT * FROM logout_operations WHERE grant_id=?", grant["id"])
        if not row:
            raise Problem(404, "NOT_FOUND", "退出操作不存在")
        if not grant["revoked_at"]:
            revoke_grant(db, device, grant)
        result = json.loads(row["body"])
        if result["timerOutcome"] != "pending":
            return data_response(result)
        space = db.one("SELECT * FROM spaces WHERE id=?", grant["user_id"])
        if space and row["request"]:
            outcome = retry_logout_timer(db, space, device, json.loads(row["request"]))
            result = {"grantId": grant["id"], "revoked": True, **outcome}
            db.run("UPDATE logout_operations SET body=? WHERE grant_id=?", wire_json(result), grant["id"])
    return data_response(result)


async def issue_mail(req, user_id, purpose, email):
    mailer = req.request.app.state.mailer
    if not mailer:
        raise Problem(503, "MAIL_UNAVAILABLE", "邮件服务暂不可用")
    token = token_urlsafe(32)
    with req.db.transaction():
        req.db.run("DELETE FROM mail_tokens WHERE user_id=? AND purpose=?", user_id, purpose)
        req.db.run(
            "INSERT INTO mail_tokens(token_hash,user_id,purpose,email,expires_at) VALUES(?,?,?,?,?)",
            digest(token), user_id, purpose, email, iso(now_ms() + 30 * 60_000),
        )
    base = req.request.app.state.public_url
    await asyncio.to_thread(
        mailer.send, email, "StudySteady 邮箱验证" if purpose == "bind" else "StudySteady 密码重设",
        f"请在 30 分钟内打开 {base}/settings#{purpose}={token}",
    )


@router.post("/email/bind-requests", dependencies=LIMIT, status_code=202)
async def request_bind(req: Authorized):
    email = js_string(req.body.get("email") or "").strip().lower()
    if string_length(email) > 254 or not re.fullmatch(r"[^\s@]+@[^\s@]+\.[^\s@]+", email):
        raise Problem(422, "VALIDATION_FAILED", "邮箱格式无效")
    user = req.db.one("SELECT * FROM users WHERE id=? AND kind='personal'", req.user["id"])
    password = req.body.get("password")
    if not user or not isinstance(password, str):
        raise Problem(403, "REAUTH_REQUIRED", "绑定邮箱需要验证当前密码")
    if not hmac.compare_digest(await password_hash(password, user["salt"]), user["password"]):
        raise Problem(403, "REAUTH_REQUIRED", "密码不正确")
    await issue_mail(req, user["id"], "bind", email)
    return data_response({"sent": True}, status=202)


@router.post("/email/confirm")
async def confirm_email(req: Authorized):
    token = digest(js_string(req.body.get("token") or ""))
    with req.db.transaction():
        row = req.db.one(
            "SELECT * FROM mail_tokens WHERE token_hash=? AND purpose='bind' AND user_id=? AND used_at IS NULL AND expires_at>?",
            token, req.user["id"], iso(),
        )
        if not row:
            raise Problem(400, "INVALID_TOKEN", "验证链接无效或已过期")
        req.db.run("UPDATE users SET email=?,email_verified=1 WHERE id=?", row["email"], row["user_id"])
        req.db.run("UPDATE mail_tokens SET used_at=? WHERE token_hash=?", iso(), token)
    return data_response({"verified": True})


@router.post("/password/reset-requests", dependencies=LIMIT, status_code=202)
async def request_reset(req: PublicRequest):
    username = js_string(req.body.get("username") or "").strip()
    user = req.db.one("SELECT * FROM users WHERE username=? COLLATE NOCASE AND email_verified=1", username)
    if user:
        try:
            await issue_mail(req, user["id"], "reset", user["email"])
        except Exception:
            # The response is identical for unknown accounts and mail failures.
            pass
    return data_response({"accepted": True}, status=202)


@router.post("/password/reset", dependencies=LIMIT)
async def reset_password(req: PublicRequest):
    token, password = digest(js_string(req.body.get("token") or "")), req.body.get("password")
    if not valid_password(password):
        raise Problem(422, "VALIDATION_FAILED", "密码需为 12–128 位")
    sql = "SELECT * FROM mail_tokens WHERE token_hash=? AND purpose='reset' AND used_at IS NULL AND expires_at>?"
    if not req.db.one(sql, token, iso()):
        raise Problem(400, "INVALID_TOKEN", "重设链接无效或已过期")
    salt = token_hex(16)
    hashed = await password_hash(password, salt)
    with req.db.transaction():
        row = req.db.one(sql, token, iso())
        if not row:
            raise Problem(400, "INVALID_TOKEN", "重设链接无效或已过期")
        req.db.run("UPDATE users SET password=?,salt=? WHERE id=?", hashed, salt, row["user_id"])
        req.db.run("UPDATE grants SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL", iso(), row["user_id"])
        req.db.run("UPDATE mail_tokens SET used_at=? WHERE token_hash=?", iso(), token)
    return data_response({"reset": True})

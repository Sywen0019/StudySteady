import hmac
import json
import re
from hashlib import sha256
from urllib.parse import urlsplit

from fastapi import APIRouter

from .common import (
    MAX_SAFE_INTEGER, Problem, b64, identifier, integer, iso, js_string, number, short,
    string_length, unb64, valid_date, valid_stamp, wire_json,
)
from .http import Authorized, WriteResult, data_response, etag, require_match, write, write_data


router = APIRouter()
ACTIVE_STATUSES = ("running", "paused")
ENTITIES = ("projects", "tasks", "sessions")
ALLOWED = {
    "projects": {"id", "revision", "name", "description", "color", "icon", "category", "dueDate", "createdAt", "clientModifiedAt"},
    "tasks": {"id", "revision", "title", "description", "projectId", "dueDate", "priority", "status", "estimatedMinutes", "createdAt", "completedAt", "clientModifiedAt", "source"},
    "settings": {"id", "revision", "name", "dailyGoal", "focusMinutes", "theme", "brief"},
    "sessions": {"id", "revision", "date", "minutes", "taskId"},
}
EDITABLE = {
    "projects": {"name", "description", "color", "icon", "category", "dueDate"},
    "tasks": {"title", "description", "projectId", "dueDate", "priority", "status", "estimatedMinutes", "completedAt", "source"},
    "settings": {"name", "dailyGoal", "focusMinutes", "theme", "brief"},
}
DEFAULTS = {
    "projects": {"description": "", "icon": "book-open", "category": "个人学习", "dueDate": None},
    "tasks": {"description": "", "projectId": None, "dueDate": None, "priority": "medium", "status": "todo", "estimatedMinutes": 30, "completedAt": None},
}


def valid_brief(value):
    if not isinstance(value, dict) or len(wire_json(value)) > 2000000:
        return False
    prefs, days, feedback, documents = (value.get("preferences", {}), value.get("days", {}), value.get("feedback", {}), value.get("documents", []))
    if not all(isinstance(item, dict) for item in (prefs, days, feedback)) or not isinstance(documents, list):
        return False
    def strings(items):
        return isinstance(items, list) and all(short(item, 2048, required=True) for item in items)
    def safe_url(url):
        if not short(url, 2048, required=True):
            return False
        try:
            parts = urlsplit(url)
            return parts.scheme.lower() in ("http", "https") and bool(parts.hostname) and not parts.username and not parts.password
        except ValueError:
            return False
    def safe_document(doc):
        if not isinstance(doc, dict) or not short(doc.get("id"), 200, required=True) or not safe_url(doc.get("url")):
            return False
        summary = doc.get("summary") or {}
        if not isinstance(summary, dict) or not isinstance(summary.get("claims", []), list):
            return False
        return all(isinstance(claim, dict) and isinstance(claim.get("citations", []), list) and all(isinstance(citation, dict) and safe_url(citation.get("url")) for citation in claim.get("citations", [])) for claim in summary.get("claims", []))
    projects = prefs.get("projectTopics", {})
    reasons = value.get("reasons", {})
    return (all(strings(prefs.get(key, [])) for key in ("topics", "sources", "excludeWords"))
            and isinstance(projects, dict) and all(short(k, 200, required=True) and strings(v) for k, v in projects.items())
            and all(valid_date(k) and strings(v) and len(v) <= 3 for k, v in days.items())
            and all(short(k, 200, required=True) and isinstance(v, dict) and all(key in ("read", "favorite", "ignored") and isinstance(flag, bool) for key, flag in v.items()) for k, v in feedback.items())
            and isinstance(reasons, dict) and all(valid_date(day) and isinstance(items, dict) and all(short(doc_id, 200, required=True) and isinstance(reason, dict) and strings(reason.get("topics", [])) and isinstance(reason.get("projects", []), list) and all(isinstance(project, dict) and short(project.get("id"), 200, required=True) and short(project.get("name"), 1000, required=True) for project in reason.get("projects", [])) for doc_id, reason in items.items()) for day, items in reasons.items())
            and all(safe_document(doc) for doc in documents))


def get_record(db, space, entity, record_id):
    # 单条记录也要限定学习空间和实体类型。
    row = db.one("SELECT * FROM records WHERE space_id=? AND entity=? AND id=?", space["id"], entity, record_id)
    if row:
        return {**row, "epoch": space["epoch"], "data": json.loads(row["body"])}
    return None


def event(db, space, entity, record_id, action, revision, data, *, stamp=None):
    db.run(
        "INSERT INTO events(space_id,epoch,entity,record_id,action,revision,body,created_at) VALUES(?,?,?,?,?,?,?,?)",
        space["id"], space["epoch"], entity, record_id, action, revision,
        None if data is None else wire_json(data), stamp or iso(),
    )
    db.run("UPDATE spaces SET revision=revision+1 WHERE id=?", space["id"])


def put(db, space, entity, record_id, value, *, deleted=False):
    old = get_record(db, space, entity, record_id)
    revision = (old["revision"] if old else 0) + 1
    data = {**value, "id": record_id, "revision": revision}
    db.run(
        "INSERT INTO records(space_id,entity,id,revision,body,deleted) VALUES(?,?,?,?,?,?) "
        "ON CONFLICT(space_id,entity,id) DO UPDATE SET revision=excluded.revision,body=excluded.body,deleted=excluded.deleted",
        space["id"], entity, record_id, revision, wire_json(data), int(deleted),
    )
    event(db, space, entity, record_id, "delete" if deleted else "upsert", revision, None if deleted else data)
    return {"entity": entity, "id": record_id, "epoch": space["epoch"], "revision": revision, "data": data, "deleted": deleted}


def live(db, space, entity):
    # 只读取当前学习空间中指定类型的未删除记录。
    return [
        json.loads(row["body"])
        for row in db.all("SELECT body FROM records WHERE space_id=? AND entity=? AND deleted=0 ORDER BY rowid DESC", space["id"], entity)
    ]


def active_timer(db, space):
    return next((timer for timer in live(db, space, "timers") if timer["status"] in ACTIVE_STATUSES), None)


def delete_record(db, space, entity, record):
    other, field = {"projects": ("tasks", "projectId"), "tasks": ("sessions", "taskId")}[entity]
    for value in live(db, space, other):
        if value.get(field) == record["id"]:
            put(db, space, other, value["id"], {**value, field: None})
    return put(db, space, entity, record["id"], record["data"], deleted=True)


def validate(db, space, entity, value, *, skip_references=False):
    if not isinstance(value, dict) or value.keys() - ALLOWED[entity]:
        raise Problem(422, "VALIDATION_FAILED", "包含不支持的字段")
    if "id" in value and not short(value["id"], 200, required=True):
        raise Problem(422, "VALIDATION_FAILED", "编号无效")
    if "clientModifiedAt" in value and not valid_stamp(value["clientModifiedAt"]):
        raise Problem(422, "VALIDATION_FAILED", "修改时间无效")

    def optional_date(key):
        day = value.get(key)
        return day is None or day == "" or valid_date(day)

    def optional_id(key):
        identifier_value = value.get(key)
        return identifier_value is None or identifier_value == "" or short(identifier_value, 200, required=True)

    def range_ok(key, low, high):
        scalar = value.get(key)
        return number(scalar) and low <= scalar <= high

    if entity == "projects":
        color = value.get("color")
        if not (
            short(value.get("name"), 1000, required=True) and short(value.get("description"), 100000)
            and short(value.get("icon"), 1000) and short(value.get("category"), 1000)
            and isinstance(color, str) and re.fullmatch(r"#[0-9a-fA-F]{6}", color)
            and optional_date("dueDate") and valid_stamp(value.get("createdAt"))
        ):
            raise Problem(422, "VALIDATION_FAILED", "项目名称、颜色或日期无效")
    elif entity == "tasks":
        source = value.get("source")
        if source is not None and (not isinstance(source, dict) or set(source) != {"document_id", "version", "url"} or not all(short(source.get(k), 2048, required=True) for k in source)):
            raise Problem(422, "VALIDATION_FAILED", "任务资料来源无效")
        if not (
            short(value.get("title"), 1000, required=True) and short(value.get("description"), 100000)
            and optional_id("projectId") and value.get("status") in ("todo", "in-progress", "done")
            and value.get("priority") in ("high", "medium", "low") and optional_date("dueDate")
            and range_ok("estimatedMinutes", 0, 1440) and valid_stamp(value.get("createdAt"))
        ):
            raise Problem(422, "VALIDATION_FAILED", "任务字段无效")
        if value.get("projectId") and not skip_references:
            project = get_record(db, space, "projects", value["projectId"])
            if not project or project["deleted"]:
                raise Problem(422, "INVALID_PROJECT", "所选项目不存在")
        if value["status"] == "done":
            if not valid_stamp(value.get("completedAt")):
                raise Problem(422, "VALIDATION_FAILED", "已完成任务需要完成时间")
        else:
            value["completedAt"] = None
    elif entity == "settings":
        brief = value.get("brief")
        if brief is not None and not valid_brief(brief):
            raise Problem(422, "VALIDATION_FAILED", "学习简报设置无效")
        if not (
            short(value.get("name"), 1000, required=True) and value.get("theme") in ("light", "dark", "system")
            and range_ok("dailyGoal", 15, 720) and range_ok("focusMinutes", 1, 120)
        ):
            raise Problem(422, "VALIDATION_FAILED", "偏好设置无效")
    elif not (
        valid_date(value.get("date")) and range_ok("minutes", 0, 1440)
        and value["minutes"] > 0 and optional_id("taskId")
    ):
        raise Problem(422, "VALIDATION_FAILED", "专注记录无效")


def cursor_signature(req, payload, *, list_cursor):
    signed = f"list:{payload}" if list_cursor else payload
    secret = req.request.app.state.cursor_secret.encode()
    return hmac.new(secret, signed.encode(), sha256).digest()


def encode_cursor(req, position, entity=None):
    data = {"spaceId": req.space["id"], "epoch": req.space["epoch"]}
    if entity is None:
        data["seq"] = position
    else:
        data.update(entity=entity, rowid=position)
    payload = b64(wire_json(data).encode("utf-8"))
    return f"{payload}.{b64(cursor_signature(req, payload, list_cursor=entity is not None))}"


def decode_cursor(req, value, entity=None):
    list_cursor = entity is not None
    if not list_cursor and value == "0":
        return 0
    invalid = Problem(400, "INVALID_CURSOR", "列表游标无效" if list_cursor else "同步游标无效")
    if not isinstance(value, str) or (list_cursor and string_length(value) > 2048):
        raise invalid
    try:
        payload, signature = value.split(".")
        if not hmac.compare_digest(unb64(signature), cursor_signature(req, payload, list_cursor=list_cursor)):
            raise invalid
        data = json.loads(unb64(payload))
    except (ValueError, UnicodeError) as error:
        raise invalid from error
    if not isinstance(data, dict):
        raise invalid
    position = data.get("rowid" if list_cursor else "seq")
    if (
        data.get("spaceId") != req.space["id"] or (list_cursor and data.get("entity") != entity)
        or not integer(position) or not int(list_cursor) <= position <= MAX_SAFE_INTEGER
    ):
        raise invalid
    if data.get("epoch") != req.space["epoch"]:
        raise Problem(409, "DATA_EPOCH_MISMATCH", "数据已重置，请重新读取列表" if list_cursor else "数据已重置，请重新同步")
    return int(position)


def retention_floor(db, space):
    row = db.one("SELECT pruned_through FROM event_retention WHERE space_id=? AND epoch=?", space["id"], space["epoch"])
    return row["pruned_through"] if row else 0


@router.get("/sync/snapshot")
async def snapshot(req: Authorized):
    db, space = req.db, req.space
    # 使用已授权的学习空间组装同步快照。
    with db.transaction(immediate=False):
        data = {entity: live(db, space, entity) for entity in ENTITIES}
        settings = get_record(db, space, "settings", "settings")
        if settings:
            data["settings"] = settings["data"]
        data["timer"] = active_timer(db, space)
        latest = db.one("SELECT COALESCE(MAX(seq),0) AS seq FROM events WHERE space_id=?", space["id"])["seq"]
        cursor = encode_cursor(req, max(latest, retention_floor(db, space)))
    return data_response(data, space=space, meta={"dataRevision": space["revision"], "cursor": cursor})


@router.get("/sync/changes")
async def changes(req: Authorized):
    space = req.space
    cursor = decode_cursor(req, js_string(req.query("cursor") or "0"))
    if cursor < retention_floor(req.db, space):
        raise Problem(410, "SYNC_CURSOR_EXPIRED", "同步记录已过期，请重新获取快照")
    try:
        limit = float(js_string(req.query("limit"))) or 100
        if limit != limit:
            limit = 100
    except ValueError:
        limit = 100
    limit = min(200, max(1, limit))
    rows = req.db.all("SELECT * FROM events WHERE space_id=? AND epoch=? AND seq>? ORDER BY seq LIMIT ?", space["id"], space["epoch"], cursor, limit + 1)
    page = rows[:int(limit)]
    data = [
        {"entity": row["entity"], "id": row["record_id"], "action": row["action"], "revision": row["revision"],
         "data": json.loads(row["body"]) if row["body"] else None, "dataEpoch": row["epoch"]}
        for row in page
    ]
    return data_response(data, space=space, meta={"nextCursor": encode_cursor(req, page[-1]["seq"] if page else cursor), "hasMore": len(rows) > limit})


def list_page(req, entity):
    raw_limit, raw_cursor = req.query("limit"), req.query("cursor")
    if raw_limit is not None and (
        not isinstance(raw_limit, str) or not re.fullmatch(r"[1-9][0-9]{0,2}", raw_limit) or int(raw_limit) > 200
    ):
        raise Problem(400, "INVALID_LIMIT", "每页数量须为 1 至 200")
    limit = 100 if raw_limit is None else int(raw_limit)
    last = MAX_SAFE_INTEGER if raw_cursor is None else decode_cursor(req, raw_cursor, entity)
    rows = req.db.all(
        "SELECT rowid,body FROM records WHERE space_id=? AND entity=? AND deleted=0 AND rowid<? ORDER BY rowid DESC LIMIT ?",
        req.space["id"], entity, last, limit + 1,
    )
    page, has_more = rows[:limit], len(rows) > limit
    next_cursor = encode_cursor(req, page[-1]["rowid"], entity) if has_more else None
    return data_response(
        [json.loads(row["body"]) for row in page], space=req.space, meta={"nextCursor": next_cursor, "hasMore": has_more},
    )


def record_response(req, entity, record_id):
    record = get_record(req.db, req.space, entity, record_id)
    if not record or record["deleted"]:
        raise Problem(404, "NOT_FOUND", "数据不存在")
    return data_response(record["data"], space=req.space, etag=etag(record))


def updated_record(req, space, entity, record_id, value, status=200):
    validate(req.db, space, entity, value)
    saved = put(req.db, space, entity, record_id, value)
    return write_data(saved["data"], space, status=status, etag=etag(saved))


def register_resource(entity):
    async def list_resources(req: Authorized):
        return list_page(req, entity)

    async def get_resource(req: Authorized):
        return record_response(req, entity, req.param("id"))

    async def deletion(req: Authorized):
        supplied = req.headers.get("X-Data-Epoch")
        if supplied is not None and supplied != req.space["epoch"]:
            raise Problem(410, "DATA_EPOCH_MISMATCH", "数据已重置，请重新同步")
        record = get_record(req.db, req.space, entity, req.param("id"))
        if not record:
            raise Problem(404, "NOT_FOUND", "数据不存在")
        return data_response({"id": record["id"], "deleted": bool(record["deleted"]), "revision": record["revision"]}, space=req.space)

    @write
    def create_resource(req, space):
        value = req.body["data"] if "data" in req.body and req.body["data"] is not None else req.payload
        if not isinstance(value, dict):
            raise Problem(422, "VALIDATION_FAILED", "包含不支持的字段")
        record_id = value.get("id") or identifier()
        if not isinstance(record_id, str) or string_length(record_id) > 200:
            raise Problem(422, "VALIDATION_FAILED", "编号无效")
        if get_record(req.db, space, entity, record_id):
            raise Problem(409, "ID_EXISTS", "编号已存在")
        data = {**DEFAULTS[entity], **value}
        if data.get("createdAt") is None:
            data["createdAt"] = iso()
        data.pop("revision", None)
        return updated_record(req, space, entity, record_id, data, 201)

    @write
    def update_resource(req, space):
        record = get_record(req.db, space, entity, req.param("id"))
        require_match(req, record)
        changes = req.body.get("changes")
        if not isinstance(changes, dict):
            raise Problem(422, "VALIDATION_FAILED", "修改内容无效")
        if changes.keys() - EDITABLE[entity]:
            raise Problem(422, "VALIDATION_FAILED", "存在不可修改的字段")
        value = {**record["data"], **changes, "clientModifiedAt": req.body.get("clientModifiedAt") or iso()}
        return updated_record(req, space, entity, record["id"], value)

    @write
    def remove_resource(req, space):
        record = get_record(req.db, space, entity, req.param("id"))
        require_match(req, record)
        delete_record(req.db, space, entity, record)
        return WriteResult(status=204)

    router.add_api_route(f"/{entity}", list_resources, methods=["GET"])
    router.add_api_route(f"/{entity}/{{id}}", get_resource, methods=["GET"])
    router.add_api_route(f"/{entity}/{{id}}/deletion", deletion, methods=["GET"])
    router.add_api_route(f"/{entity}", create_resource, methods=["POST"])
    router.add_api_route(f"/{entity}/{{id}}", update_resource, methods=["PATCH"])
    router.add_api_route(f"/{entity}/{{id}}", remove_resource, methods=["DELETE"])


for resource in ("projects", "tasks"):
    register_resource(resource)


@router.get("/settings")
async def settings(req: Authorized):
    return record_response(req, "settings", "settings")


@router.patch("/settings")
@write
def update_settings(req, space):
    record = get_record(req.db, space, "settings", "settings")
    require_match(req, record)
    changes = req.body.get("changes")
    if not isinstance(changes, dict) or changes.keys() - EDITABLE["settings"]:
        raise Problem(422, "VALIDATION_FAILED", "设置字段无效")
    return updated_record(req, space, "settings", "settings", {**record["data"], **changes})


@router.get("/focus-sessions")
async def sessions(req: Authorized):
    return list_page(req, "sessions")

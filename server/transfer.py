import json
import re
from datetime import date, timedelta
from secrets import token_urlsafe

from fastapi import APIRouter

from .accounts import LIMIT, acquire_device, device_cookie, grant_user
from .common import DAY, Problem, digest, identifier, iso, js_string, new_epoch, now_ms, number, strict_equal, timestamp, valid_date, wire_json
from .database import ROOT
from .http import Authorized, PublicRequest, data_response, write, write_data
from .records import ENTITIES, event, get_record, live, put, validate


router = APIRouter()
DEMO_CONTENT = json.loads((ROOT / "src/data/demo-content.json").read_text(encoding="utf-8"))
DEMO_NAMES = ("演示一", "演示二")


def create_demo_data(index):
    reference = date.today()

    def days(offset):
        return (reference + timedelta(days=offset)).isoformat()

    created_at = days(-20) + "T08:00:00.000+08:00"
    projects = []
    alternative = ("语言学习", "科学探索", "读书计划", "创意实践")
    for i, template in enumerate(DEMO_CONTENT["projects"]):
        project = template.copy()
        offset = project.pop("dueOffset")
        if index:
            project["name"] = alternative[i]
        projects.append({**project, "dueDate": days(offset), "createdAt": created_at})
    tasks = []
    for i, (title, project, offset, priority, status, minutes, description) in enumerate(DEMO_CONTENT["tasks"], 1):
        tasks.append({
            "id": f"task-{i}", "title": f"演示二 · {i} {title}" if index else title, "description": description,
            "projectId": project, "priority": priority, "status": status, "estimatedMinutes": minutes,
            "dueDate": days(offset), "createdAt": created_at,
            "completedAt": days(offset) + "T10:00:00.000+08:00" if status == "done" else None,
        })
    minutes_by_day = (45, 90, 120, 65, 100, 35, 80)
    sessions = [
        {"id": f"session-demo-{offset + 28}", "date": days(offset), "minutes": 75 if offset == 0 else minutes_by_day[abs(offset) % 7], "taskId": ""}
        for offset in range(-27, 1) if offset == 0 or offset % 5
    ]
    return {
        "projects": projects, "tasks": tasks, "sessions": sessions,
        "settings": {"name": DEMO_NAMES[index], "dailyGoal": 120, "focusMinutes": 25, "theme": "light"},
    }


def seed_demo(db, user_id, index):
    data = create_demo_data(index)
    space = db.one("SELECT * FROM spaces WHERE id=?", user_id)
    for entity in ENTITIES:
        for item in data[entity]:
            put(db, space, entity, item["id"], item)
    put(db, space, "settings", "settings", data["settings"])


def demo_grants(db, device_id, users):
    return [
        {"id": user_id, "username": DEMO_NAMES[i], "kind": "demo", "grantId": grant_user(db, device_id, user_id)}
        for i, user_id in enumerate(users)
    ]


@router.post("/demo/experiences", status_code=201)
async def new_demo(req: PublicRequest):
    db, experience_id, users = req.db, identifier(), [identifier(), identifier()]
    with db.transaction():
        device_id, token = acquire_device(req)
        for index, user_id in enumerate(users):
            db.run(
                "INSERT INTO users(id,username,password,salt,kind,created_at) VALUES(?,?,?,?,?,?)",
                user_id, f"demo-{user_id}", "", "", "demo", iso(),
            )
            db.run("INSERT INTO spaces(id,epoch) VALUES(?,?)", user_id, new_epoch())
            seed_demo(db, user_id, index)
        db.run("INSERT INTO demo_experiences VALUES(?,?,?,?)", experience_id, *users, iso())
        accounts = demo_grants(db, device_id, users)
    return device_cookie(req, data_response({"experienceId": experience_id, "accounts": accounts}, status=201), token)


@router.post("/demo/experiences/{id}/join-codes", status_code=201)
async def join_code(req: Authorized):
    experience = req.db.one(
        "SELECT * FROM demo_experiences WHERE id=? AND (user_a=? OR user_b=?)", req.param("id"), req.user["id"], req.user["id"],
    )
    if not experience or req.user["kind"] != "demo":
        raise Problem(404, "NOT_FOUND", "演示不存在")
    code, expires = token_urlsafe(18), iso(now_ms() + 600_000)
    req.db.run("INSERT INTO demo_codes(code_hash,experience_id,expires_at) VALUES(?,?,?)", digest(code), experience["id"], expires)
    return data_response({"code": code, "expiresAt": expires}, status=201)


@router.post("/demo/experiences/join", dependencies=LIMIT)
async def join_demo(req: PublicRequest):
    db = req.db
    with db.transaction():
        code_hash = digest(js_string(req.body.get("code") or ""))
        code = db.one("SELECT * FROM demo_codes WHERE code_hash=? AND used_at IS NULL AND expires_at>?", code_hash, iso())
        if not code:
            raise Problem(400, "INVALID_CODE", "体验码无效或已过期")
        experience = db.one("SELECT * FROM demo_experiences WHERE id=? AND last_seen>?", code["experience_id"], iso(now_ms() - 7 * DAY))
        if not experience:
            raise Problem(410, "DEMO_EXPIRED", "演示已过期")
        db.run("UPDATE demo_codes SET used_at=? WHERE code_hash=?", iso(), code_hash)
        device_id, token = acquire_device(req)
        accounts = demo_grants(db, device_id, (experience["user_a"], experience["user_b"]))
    return device_cookie(req, data_response({"experienceId": experience["id"], "accounts": accounts}), token)


def require_space_revision(req, space):
    if not strict_equal(req.body.get("expectedDataRevision"), space["revision"]):
        raise Problem(409, "DATA_VERSION_MISMATCH", "数据已变化，请重新确认")


@router.post("/demo/restore")
@write
def restore_demo(req, space):
    if req.user["kind"] != "demo":
        raise Problem(403, "DEMO_ONLY", "只有演示账号可以恢复演示")
    require_space_revision(req, space)
    db, user_id = req.db, space["id"]
    experience = db.one("SELECT * FROM demo_experiences WHERE user_a=? OR user_b=?", user_id, user_id)
    if not experience:
        raise Problem(404, "NOT_FOUND", "演示不存在")
    db.run("DELETE FROM records WHERE space_id=?", user_id)
    db.run("UPDATE spaces SET epoch=?,revision=revision+1 WHERE id=?", new_epoch(), user_id)
    seed_demo(db, user_id, int(experience["user_b"] == user_id))
    fresh = db.one("SELECT * FROM spaces WHERE id=?", user_id)
    event(db, fresh, "space", user_id, "reset", fresh["revision"], None)
    return write_data({"dataEpoch": fresh["epoch"]}, fresh)


def text(value, fallback=""):
    return value.strip() if isinstance(value, str) else fallback


def backup_ids(items, label):
    ids = [item.get("id") if isinstance(item, dict) else None for item in items]
    if not all(isinstance(item, str) and item for item in ids) or len(set(ids)) != len(ids):
        raise Problem(422, "INVALID_BACKUP", f"{label}编号缺失或重复。")
    return set(ids)


def normalize_backup(backup):
    def invalid(message):
        return Problem(422, "INVALID_BACKUP", message)

    if not isinstance(backup, dict) or not strict_equal(backup.get("version"), 1) or not (
        all(isinstance(backup.get(entity), list) for entity in ENTITIES) and isinstance(backup.get("settings"), dict)
    ):
        raise invalid("备份格式不正确，请选择 StudySteady 导出的 JSON 文件。")
    project_ids = backup_ids(backup["projects"], "项目")
    task_ids = backup_ids(backup["tasks"], "任务")
    backup_ids(backup["sessions"], "专注记录")
    projects, tasks, sessions = [], [], []

    def reference(value, ids):
        return not value or (isinstance(value, str) and value in ids)

    def bounded(value, low, high):
        return number(value) and low <= value <= high

    for project in backup["projects"]:
        color = project.get("color")
        if not (
            text(project.get("name")) and isinstance(color, str) and re.fullmatch(r"#[0-9a-fA-F]{6}", color)
            and (not project.get("dueDate") or valid_date(project["dueDate"])) and timestamp(project.get("createdAt")) is not None
        ):
            raise invalid("项目数据包含无效的名称、颜色或日期。")
        projects.append({
            "id": project["id"], "name": text(project["name"]), "description": text(project.get("description")),
            "color": color, "icon": text(project.get("icon"), "book-open"), "category": text(project.get("category"), "个人学习"),
            "dueDate": project.get("dueDate") or "", "createdAt": project["createdAt"],
        })
    for task in backup["tasks"]:
        status, priority = task.get("status"), task.get("priority")
        if not (
            text(task.get("title")) and status in ("todo", "in-progress", "done") and priority in ("high", "medium", "low")
            and (not task.get("dueDate") or valid_date(task["dueDate"])) and reference(task.get("projectId"), project_ids)
            and bounded(task.get("estimatedMinutes"), 0, 1440) and timestamp(task.get("createdAt")) is not None
            and (status != "done" or timestamp(task.get("completedAt")) is not None)
        ):
            raise invalid("任务数据包含无效的状态、日期、时长或项目关联。")
        tasks.append({
            "id": task["id"], "title": text(task["title"]), "description": text(task.get("description")),
            "projectId": task.get("projectId") or "", "dueDate": task.get("dueDate") or "", "priority": priority,
            "status": status, "estimatedMinutes": task["estimatedMinutes"], "createdAt": task["createdAt"],
            "completedAt": task["completedAt"] if status == "done" else None,
            **({"source": task["source"]} if "source" in task else {}),
        })
    for session in backup["sessions"]:
        if not (
            valid_date(session.get("date")) and bounded(session.get("minutes"), 0, 1440) and session["minutes"] > 0
            and reference(session.get("taskId"), task_ids)
        ):
            raise invalid("专注记录包含无效的日期、时长或任务关联。")
        sessions.append({"id": session["id"], "date": session["date"], "minutes": session["minutes"], "taskId": session.get("taskId") or ""})
    settings = backup["settings"]
    if not (
        text(settings.get("name")) and settings.get("theme") in ("light", "dark", "system")
        and bounded(settings.get("dailyGoal"), 15, 720) and bounded(settings.get("focusMinutes"), 1, 120)
    ):
        raise invalid("偏好设置中的目标或专注时长不正确。")
    return {
        "version": 1, "projects": projects, "tasks": tasks, "sessions": sessions,
        "settings": {"name": text(settings["name"]), **{key: settings[key] for key in ("dailyGoal", "focusMinutes", "theme")}, **({"brief": settings["brief"]} if "brief" in settings else {})},
    }


@router.post("/data/import-previews", status_code=201)
@write
def preview_import(req, space):
    db, body = req.db, req.body
    backup = normalize_backup(body.get("backup") or body.get("data") or body)
    try:
        for entity in ENTITIES:
            for item in backup[entity]:
                validate(db, space, entity, item, skip_references=True)
        validate(db, space, "settings", backup["settings"], skip_references=True)
    except Problem as error:
        raise Problem(422, "INVALID_BACKUP", str(error)) from error
    items = []
    for entity in ENTITIES:
        for item in backup[entity]:
            record = get_record(db, space, entity, item["id"])
            classification, existing_id = "new", None
            if record and not record["deleted"]:
                same = all(wire_json(value or None) == wire_json(record["data"].get(key) or None) for key, value in item.items())
                classification, existing_id = ("identical" if same else "conflict"), record["id"]
            elif entity in ("projects", "tasks"):
                field = "name" if entity == "projects" else "title"
                existing = next((value for value in live(db, space, entity) if text(value.get(field)).lower() == item[field].lower()), None)
                if existing:
                    classification, existing_id = "possible_duplicate", existing["id"]
            items.append({"key": f"{entity}:{item['id']}", "entity": entity, "id": item["id"], "classification": classification, "existingId": existing_id})
    preview_id, expires = identifier(), iso(now_ms() + 30 * 60_000)
    db.run(
        "INSERT INTO import_previews VALUES(?,?,?,?,?,?,?,NULL)",
        preview_id, space["id"], space["epoch"], space["revision"], wire_json(backup), wire_json(items), expires,
    )
    return write_data({
        "id": preview_id, "items": items, "counts": {entity: len(backup[entity]) for entity in ENTITIES},
        "settings": backup["settings"], "expiresAt": expires,
    }, space, status=201, meta={"dataRevision": space["revision"]})


def merge_brief(current, incoming, project_mapping):
    if not isinstance(incoming, dict):
        return current
    current = current if isinstance(current, dict) else {}
    old_prefs = current.get("preferences") if isinstance(current.get("preferences"), dict) else {}
    new_prefs = incoming.get("preferences") if isinstance(incoming.get("preferences"), dict) else {}

    def unique(a, b):
        return list(dict.fromkeys(x for x in (a if isinstance(a, list) else []) + (b if isinstance(b, list) else []) if isinstance(x, str)))

    prefs = {key: unique(old_prefs.get(key), new_prefs.get(key)) for key in ("topics", "sources", "excludeWords")}
    projects = dict(old_prefs.get("projectTopics") or {})
    for project, topics in (new_prefs.get("projectTopics") or {}).items():
        target = project_mapping.get(project)
        if target:
            projects[target] = unique(projects.get(target), topics)
    prefs["projectTopics"] = projects
    old_days, new_days = current.get("days") or {}, incoming.get("days") or {}
    days = {day: unique(old_days.get(day), new_days.get(day))[:3] for day in old_days.keys() | new_days.keys()}
    feedback = {**(incoming.get("feedback") or {}), **(current.get("feedback") or {})}
    reasons = {day: dict(items) for day, items in (current.get("reasons") or {}).items()}
    for day, items in (incoming.get("reasons") or {}).items():
        target_items = reasons.setdefault(day, {})
        for doc_id, reason in items.items():
            if doc_id not in target_items:
                target_items[doc_id] = {**reason, "projects": [{**project, "id": project_mapping[project["id"]]} for project in reason.get("projects", []) if project["id"] in project_mapping]}
    docs = {}
    for doc in (current.get("documents") or []) + (incoming.get("documents") or []):
        if isinstance(doc, dict) and isinstance(doc.get("id"), str):
            docs.setdefault(doc["id"], doc)
    return {"preferences": prefs, "days": days, "feedback": feedback, "documents": list(docs.values()), "reasons": reasons}


@router.post("/data/import-previews/{id}/commit")
@write
def commit_import(req, space):
    db = req.db
    preview = db.one("SELECT * FROM import_previews WHERE id=? AND space_id=?", req.param("id"), space["id"])
    if not preview or preview["expires_at"] <= iso() or preview["committed_at"]:
        raise Problem(410, "PREVIEW_EXPIRED", "导入预览已过期，请重新预览")
    if preview["epoch"] != space["epoch"] or preview["base_revision"] != space["revision"]:
        raise Problem(409, "PREVIEW_STALE", "账号数据已变化，请重新预览")
    backup = json.loads(preview["body"])
    items = {(item["entity"], item["id"]): item for item in json.loads(preview["items"])}
    choices = req.body.get("choices")
    if not isinstance(choices, dict):
        choices = {}
    mapping = {entity: {} for entity in ENTITIES}
    counts = {"created": 0, "updated": 0, "skipped": 0}
    references = {"tasks": ("projectId", "projects", "任务的项目未导入"), "sessions": ("taskId", "tasks", "记录的任务未导入")}
    for entity in ENTITIES:
        for value in backup[entity]:
            item_id = value["id"]
            info = items[entity, item_id]
            choice = choices.get(info["key"]) or {"new": "new", "identical": "existing"}.get(info["classification"])
            if choice not in ("new", "existing", "skip", "replace"):
                raise Problem(422, "IMPORT_DECISION_REQUIRED", "请处理所有重复或冲突项")
            if choice == "skip":
                counts["skipped"] += 1
                continue
            if choice in ("existing", "replace"):
                record_id = info["existingId"]
                if not record_id:
                    raise Problem(422, "INVALID_IMPORT_DECISION", "目标不存在" if choice == "existing" else "请选择有效目标")
            else:
                record_id = identifier() if get_record(db, space, entity, item_id) else item_id
            if choice != "existing":
                if entity in references:
                    field, target, error = references[entity]
                    if value.get(field):
                        mapped = mapping[target].get(value[field])
                        if not mapped:
                            raise Problem(422, "INVALID_IMPORT_REFERENCE", error)
                        value = {**value, field: mapped}
                validate(db, space, entity, value)
                put(db, space, entity, record_id, value)
            mapping[entity][item_id] = record_id
            counts[{"existing": "skipped", "replace": "updated", "new": "created"}[choice]] += 1
    existing_settings = get_record(db, space, "settings", "settings")["data"]
    incoming_brief = backup["settings"].get("brief")
    if req.body.get("importSettings") is True or incoming_brief is not None:
        settings = dict(backup["settings"] if req.body.get("importSettings") is True else existing_settings)
        merged = merge_brief(existing_settings.get("brief"), incoming_brief, mapping["projects"])
        if merged is not None:
            settings["brief"] = merged
        validate(db, space, "settings", settings)
        put(db, space, "settings", "settings", settings)
    db.run("UPDATE import_previews SET committed_at=? WHERE id=?", iso(), preview["id"])
    return write_data({"counts": counts, "mapping": mapping}, space)


@router.post("/data/clear")
@write
def clear_data(req, space):
    if req.user["kind"] != "personal":
        raise Problem(403, "PERSONAL_ONLY", "演示账号不能清空个人数据")
    require_space_revision(req, space)
    db, space_id, epoch = req.db, space["id"], new_epoch()
    db.run("DELETE FROM assistant_turns WHERE space_id=?", space_id)
    db.run("DELETE FROM assistant_history WHERE space_id=?", space_id)
    db.run("DELETE FROM records WHERE space_id=? AND entity!='settings'", space_id)
    db.run("UPDATE spaces SET epoch=?,revision=revision+1 WHERE id=?", epoch, space_id)
    for table in ("conflicts", "timer_conflicts"):
        db.run(f"DELETE FROM {table} WHERE space_id=? AND epoch<>?", space_id, epoch)
    fresh = {**space, "epoch": epoch}
    event(db, fresh, "space", space_id, "reset", space["revision"] + 1, None)
    return write_data({"dataEpoch": epoch}, fresh)

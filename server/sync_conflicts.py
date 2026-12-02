import json

from fastapi import APIRouter

from .common import DAY, Problem, identifier, iso, now_ms, short, strict_equal, string_length, timestamp, valid_stamp, wire_json
from .http import Authorized, data_response, etag, write, write_data
from .records import delete_record, event, get_record, put, validate
from .timers import expired_conflict, reconcile_candidate


router = APIRouter(prefix="/sync/conflicts")


def summary(row, candidates):
    return {
        "id": row["id"], "entity": row["entity"], "entityId": row["record_id"], "revision": row["revision"],
        "state": row["state"], "candidates": candidates, "resolvedAt": row["resolved_at"],
    }


def resource_version(record):
    return {"data": record["data"], "revision": record["revision"], "deleted": bool(record["deleted"])}


def server_candidate(current):
    return {"id": "server", **resource_version(current), "clientModifiedAt": current["data"].get("clientModifiedAt") or None}


def lookup(req, condition="1"):
    space = req.space
    conflict = req.db.one(
        f"SELECT * FROM conflicts WHERE id=? AND space_id=? AND epoch=? AND {condition}",
        req.param("id"), space["id"], space["epoch"],
    )
    if not conflict:
        raise Problem(404, "NOT_FOUND", "冲突不存在")
    return conflict


@router.get("")
async def list_conflicts(req: Authorized):
    rows = req.db.all(
        "SELECT * FROM conflicts WHERE space_id=? AND epoch=? AND (state='open' OR (state='resolved' AND resolved_at>?)) ORDER BY rowid DESC",
        req.space["id"], req.space["epoch"], iso(now_ms() - 30 * DAY),
    )
    return data_response([summary(row, json.loads(row["candidates"])) for row in rows])


@router.get("/{id}")
async def get_conflict(req: Authorized):
    conflict = lookup(req)
    if expired_conflict(conflict):
        raise Problem(410, "CANDIDATE_EXPIRED", "候选已过期")
    current = get_record(req.db, req.space, conflict["entity"], conflict["record_id"])
    candidates = []
    for candidate in json.loads(conflict["candidates"]):
        if conflict["state"] == "resolved" and candidate["id"] == conflict["selected_candidate"]:
            continue
        if conflict["state"] == "open" and candidate["id"] == "server" and current:
            candidate = {**candidate, **server_candidate(current)}
        candidates.append(candidate)
    candidates.sort(key=lambda item: (-(timestamp(item.get("clientModifiedAt")) or 0), item["id"]))
    resolved = conflict["resolved_at"]
    return data_response({
        **summary(conflict, candidates), "expiresAt": iso(timestamp(resolved) + 30 * DAY) if resolved else None,
        "current": resource_version(current) if current else None,
    })


@router.post("", status_code=201)
@write
def create_conflict(req, space):
    db, body = req.db, req.body
    entity, entity_id = body.get("entity"), body.get("entityId")
    candidate, deleted = body.get("candidate"), body.get("deleted", False)
    if not isinstance(deleted, bool):
        raise Problem(422, "VALIDATION_FAILED", "删除标记无效")
    if deleted and entity not in ("projects", "tasks"):
        raise Problem(422, "VALIDATION_FAILED", "只有任务和项目支持删除候选")
    if (
        entity not in ("projects", "tasks", "settings", "timers")
        or not short(entity_id, 200) or not entity_id
        or (not isinstance(candidate, dict) and not (deleted and candidate is None))
        or string_length(wire_json(candidate or {})) > 200000
        or ("clientModifiedAt" in body and not valid_stamp(body["clientModifiedAt"]))
        or ("deviceId" in body and not short(body["deviceId"], 200))
    ):
        raise Problem(422, "VALIDATION_FAILED", "冲突候选无效")
    if not deleted and entity != "timers":
        validate(db, space, entity, candidate.copy(), skip_references=True)
    current = get_record(db, space, entity, entity_id)
    if not current:
        raise Problem(404, "NOT_FOUND", "目标不存在")
    existing = db.one(
        "SELECT * FROM conflicts WHERE space_id=? AND epoch=? AND entity=? AND record_id=? AND state='open'",
        space["id"], space["epoch"], entity, entity_id,
    )
    candidates = json.loads(existing["candidates"]) if existing else [server_candidate(current)]
    candidates.append({
        "id": identifier(), "data": candidate or {}, "deleted": deleted,
        "clientModifiedAt": body.get("clientModifiedAt") or iso(), "deviceId": body.get("deviceId") or None,
    })
    conflict_id = existing["id"] if existing else identifier()
    revision = existing["revision"] + 1 if existing else 1
    if existing:
        db.run("UPDATE conflicts SET candidates=?,revision=? WHERE id=?", wire_json(candidates), revision, conflict_id)
    else:
        db.run(
            "INSERT INTO conflicts(id,space_id,epoch,entity,record_id,revision,candidates) VALUES(?,?,?,?,?,?,?)",
            conflict_id, space["id"], space["epoch"], entity, entity_id, revision, wire_json(candidates),
        )
    data = {"id": conflict_id, "entity": entity, "entityId": entity_id, "revision": revision, "state": "open", "candidates": candidates}
    event(db, space, "conflicts", conflict_id, "upsert", revision, data)
    return write_data(data, space, status=201)


def checked_current(req, conflict):
    current = get_record(req.db, req.space, conflict["entity"], conflict["record_id"])
    if not current or not (
        strict_equal(current["revision"], req.body.get("baseResourceRevision"))
        and strict_equal(conflict["revision"], req.body.get("baseConflictRevision"))
    ):
        raise Problem(409, "CONFLICT_STATE_CHANGED", "数据已变化，请重新确认" if conflict["state"] == "resolved" else "数据已变化，请重新选择")
    return current


def apply_candidate(db, space, conflict, current, candidate):
    entity = conflict["entity"]
    if entity == "timers":
        return reconcile_candidate(db, space, current, candidate)
    if candidate.get("deleted"):
        return delete_record(db, space, entity, current)
    value = candidate["data"].copy()
    validate(db, space, entity, value)
    return put(db, space, entity, current["id"], value)


@router.post("/{id}/resolve")
@write
def resolve_conflict(req, space):
    conflict = lookup(req, "state='open'")
    current = checked_current(req, conflict)
    candidates = json.loads(conflict["candidates"])
    selected = next((item for item in candidates if item["id"] == req.body.get("selectedCandidateId")), None)
    if not selected:
        raise Problem(422, "VALIDATION_FAILED", "候选不存在")
    refreshed = [{**item, **server_candidate(current)} if item["id"] == "server" else item for item in candidates]
    record = current if selected["id"] == "server" else apply_candidate(req.db, space, conflict, current, selected)
    req.db.run(
        "UPDATE conflicts SET state='resolved',revision=revision+1,resolved_at=?,selected_candidate=?,candidates=? WHERE id=?",
        iso(), selected["id"], wire_json(refreshed), conflict["id"],
    )
    revision = conflict["revision"] + 1
    event(req.db, space, "conflicts", conflict["id"], "upsert", revision, {"id": conflict["id"], "state": "resolved", "revision": revision})
    return write_data(record["data"], space, etag=etag(record))


@router.post("/{id}/recoveries")
@write
def recover_conflict(req, space):
    conflict = lookup(req, "state IN ('resolved','expired')")
    if expired_conflict(conflict):
        raise Problem(410, "CANDIDATE_EXPIRED", "候选已过期")
    candidate = next((item for item in json.loads(conflict["candidates"]) if item["id"] == req.body.get("candidateId")), None)
    if not candidate:
        raise Problem(404, "NOT_FOUND", "候选不存在")
    if candidate["id"] == conflict["selected_candidate"]:
        raise Problem(422, "VALIDATION_FAILED", "只能恢复未选中的候选版本")
    record = apply_candidate(req.db, space, conflict, checked_current(req, conflict), candidate)
    return write_data(record["data"], space, etag=etag(record))

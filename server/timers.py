import json
import math

from fastapi import APIRouter

from .common import DAY, Problem, identifier, integer, iso, local_date, now_ms, number, short, strict_equal, timestamp, valid_stamp, wire_json, zone
from .http import Authorized, data_response, etag, require_match, touch_device, write, write_data
from .records import ACTIVE_STATUSES, active_timer, event, get_record, live, put


router = APIRouter(prefix="/focus-timers")
TERMINAL = ("completed", "ended", "cancelled")
TIMER_FIELDS = {"id", "sessionId", "taskId", "status", "durationSeconds", "remainingSeconds", "deadlineAt", "timeZone", "createdAt"}
CONFLICT_PATH = "/round-conflicts"


def remaining_at(timer, at=None):
    remaining = timer.get("remainingSeconds")
    fallback = remaining if integer(remaining) else timer["durationSeconds"]
    deadline = timestamp(timer.get("deadlineAt"))
    if timer["status"] != "running" or deadline is None:
        return fallback
    return min(timer["durationSeconds"], max(0, math.ceil((deadline - (now_ms() if at is None else at)) / 1000)))


def connection_for(db, space, timer=None, *, require_active=False):
    stamp = now_ms()
    rows = db.all(
        "SELECT a.device_id AS deviceId,a.last_seen AS lastSeen FROM device_activity a "
        "JOIN grants g ON g.device_id=a.device_id AND g.user_id=a.user_id "
        "WHERE a.user_id=? AND g.revoked_at IS NULL AND g.last_seen>? AND g.created_at>?",
        space["id"], iso(stamp - 30 * DAY), iso(stamp - 90 * DAY),
    )
    floor = iso(stamp - 60_000)
    online = {row["deviceId"] for row in rows if row["lastSeen"] and row["lastSeen"] > floor}
    last_seen = max((row["lastSeen"] for row in rows if row["lastSeen"]), default=None)
    active = timer and timer["status"] in ACTIVE_STATUSES
    state = "live" if online and (active or not require_active) else "pending" if active else "none"
    return {"state": state, "activeDevices": len(online), "lastSeenAt": last_seen, "windowSeconds": 60}


def timer_result(record, space, *, status=200, **extra):
    return write_data(record["data"], space, status=status, etag=etag(record), **extra)


def valid_timer_id(value):
    return short(value, 200) and bool(value)


def new_timer(db, space, user, value):
    if not isinstance(value, dict) or value.keys() - TIMER_FIELDS:
        raise Problem(422, "VALIDATION_FAILED", "计时字段无效")
    if any(key in value and not valid_timer_id(value[key]) for key in ("id", "sessionId")) or (
        value.get("taskId") not in (None, "") and not valid_timer_id(value["taskId"])
    ):
        raise Problem(422, "VALIDATION_FAILED", "计时编号无效")
    if "createdAt" in value and not valid_stamp(value["createdAt"]):
        raise Problem(422, "VALIDATION_FAILED", "创建时间无效")
    if value.get("deadlineAt") is not None and not valid_stamp(value["deadlineAt"]):
        raise Problem(422, "VALIDATION_FAILED", "截止时间无效")
    if "timeZone" in value:
        if not short(value["timeZone"], 100):
            raise Problem(422, "VALIDATION_FAILED", "时区无效")
        zone(value["timeZone"])
    timer_id = value.get("id") or identifier()
    if get_record(db, space, "timers", timer_id):
        raise Problem(409, "ID_EXISTS", "计时编号已存在")
    duration = value.get("durationSeconds")
    if not integer(duration) or not 60 <= duration <= 7200:
        raise Problem(422, "VALIDATION_FAILED", "专注时长无效")
    if value.get("taskId"):
        task = get_record(db, space, "tasks", value["taskId"])
        if not task or task["deleted"]:
            raise Problem(422, "INVALID_TASK", "所选任务不存在")
    remaining = value.get("remainingSeconds")
    if remaining is None:
        remaining = duration
    if not integer(remaining) or not 0 <= remaining <= duration:
        raise Problem(422, "VALIDATION_FAILED", "剩余时长无效")
    session_id = value.get("sessionId") or timer_id
    if get_record(db, space, "sessions", session_id) or any(
        json.loads(row["body"]).get("sessionId") == session_id
        for row in db.all("SELECT body FROM records WHERE space_id=? AND entity='timers'", space["id"])
    ):
        raise Problem(409, "SESSION_ID_EXISTS", "该专注记录编号已被使用")
    status = value.get("status") or "running"
    if status not in ACTIVE_STATUSES:
        raise Problem(422, "VALIDATION_FAILED", "计时状态无效")
    deadline = value.get("deadlineAt") or iso(now_ms() + remaining * 1000)
    return timer_id, {
        "sessionId": session_id, "taskId": value.get("taskId") or None, "status": status,
        "durationSeconds": duration, "remainingSeconds": remaining,
        "deadlineAt": None if status == "paused" else deadline,
        "timeZone": value.get("timeZone") or user["timezone"], "createdAt": value.get("createdAt") or iso(),
    }


def record_session(db, space, timer, elapsed, ended_at):
    task = get_record(db, space, "tasks", timer["taskId"]) if timer.get("taskId") else None
    value = {
        "date": local_date(timer.get("timeZone"), ended_at),
        "minutes": elapsed / 60,
        "taskId": task["id"] if task and not task["deleted"] else None,
    }
    return put(db, space, "sessions", timer.get("sessionId") or timer["id"], value)["data"]


def finish_timer(db, space, record, occurred_at, remaining=0):
    timer = record["data"]
    ended_at = occurred_at or timer.get("deadlineAt") or iso()
    if timestamp(ended_at) is None:
        raise Problem(422, "VALIDATION_FAILED", "完成时间无效")
    elapsed = timer["durationSeconds"] - remaining
    session = None
    if elapsed > 0:
        existing = get_record(db, space, "sessions", timer.get("sessionId") or record["id"])
        session = existing["data"] if existing and not existing["deleted"] else record_session(db, space, timer, elapsed, ended_at)
    value = {**timer, "status": "ended" if remaining > 0 else "completed", "remainingSeconds": remaining, "deadlineAt": None, "endedAt": ended_at}
    return put(db, space, "timers", record["id"], value), session


def process_departure(db, space, device_id, body, *, allow_stale=False):
    active = active_timer(db, space)
    if not active:
        return {"timerOutcome": "none"}
    timer_id, revision = body.get("timerId"), body.get("baseRevision")
    if not isinstance(timer_id, str) or not timer_id or (not allow_stale and (not integer(revision) or revision < 1)):
        return {"timerOutcome": "pending"}
    event_time = body.get("clientOccurredAt") or iso()
    occurred_at, stamp = timestamp(event_time), now_ms()
    pending = {"timerOutcome": "pending", "timerId": timer_id}
    if timer_id != active["id"] or occurred_at is None:
        return pending
    if not allow_stale and (abs(stamp - occurred_at) > 60_000 or revision != active["revision"]):
        return pending
    if body.get("dataEpoch") and body["dataEpoch"] != space["epoch"]:
        return pending
    if db.one(
        "SELECT 1 FROM grants g JOIN device_activity a ON a.device_id=g.device_id AND a.user_id=g.user_id "
        "WHERE g.user_id=? AND g.device_id<>? AND g.revoked_at IS NULL AND a.last_seen>? AND g.last_seen>? AND g.created_at>? LIMIT 1",
        space["id"], device_id, iso(stamp - 60_000), iso(stamp - 30 * DAY), iso(stamp - 90 * DAY),
    ):
        return {"timerOutcome": "continued", "timerId": timer_id}
    record = get_record(db, space, "timers", timer_id)
    updated, session = finish_timer(db, space, record, event_time, remaining_at(record["data"], occurred_at))
    return {"timerOutcome": "ended", "timerId": timer_id, "timer": updated["data"], "session": session}


@router.get("/current")
async def current(req: Authorized):
    timer = active_timer(req.db, req.space)
    connection = connection_for(req.db, req.space, timer, require_active=True)
    tag = etag({**timer, "entity": "timers", "epoch": req.space["epoch"]}) if timer else None
    return data_response(timer, space=req.space, etag=tag, meta={"dataRevision": req.space["revision"], "connection": connection})


def conflict_candidates(db, space, conflict):
    candidates = []
    for candidate in json.loads(conflict["candidates"]):
        record = get_record(db, space, "timers", candidate["round"]["id"])
        current = record if record and not record["deleted"] else None
        candidates.append({
            "id": candidate["id"], "deviceId": candidate.get("deviceId") or None,
            "clientModifiedAt": candidate.get("clientModifiedAt") or None, "receivedAt": candidate.get("receivedAt") or None,
            "revision": current["revision"] if current else candidate.get("revision", 0),
            "round": current["data"] if current else candidate["round"],
        })
    return candidates


def conflict_view(db, space, conflict):
    resolved = conflict["resolved_at"]
    return {
        "id": conflict["id"], "state": conflict["state"], "revision": conflict["revision"],
        "candidates": conflict_candidates(db, space, conflict), "createdAt": conflict["created_at"],
        "resolvedAt": resolved, "selectedCandidate": conflict["selected_candidate"],
        "expiresAt": iso(timestamp(resolved) + 30 * DAY) if resolved else None,
    }


def expired_conflict(conflict):
    return conflict["state"] == "expired" or (
        conflict["state"] == "resolved" and timestamp(conflict["resolved_at"]) + 30 * DAY <= now_ms()
    )


def round_conflict(db, space, conflict_id):
    conflict = db.one("SELECT * FROM timer_conflicts WHERE id=? AND space_id=? AND epoch=?", conflict_id, space["id"], space["epoch"])
    if not conflict:
        raise Problem(404, "NOT_FOUND", "计时冲突不存在")
    if expired_conflict(conflict):
        raise Problem(410, "CANDIDATE_EXPIRED", "计时冲突候选已过期")
    return conflict


def conflict_event(db, space, conflict_id, revision, state, selected=None, resolved=None):
    event(db, space, "timer-conflicts", conflict_id, "upsert", revision, {
        "id": conflict_id, "state": state, "revision": revision, "selectedCandidate": selected, "resolvedAt": resolved,
    })


@router.post(CONFLICT_PATH)
@write
def submit_round(req, space):
    db = req.db
    value = req.body.get("data") if req.body.get("data") is not None else req.payload
    if not isinstance(value, dict):
        raise Problem(422, "VALIDATION_FAILED", "计时候选无效")
    if value.keys() - TIMER_FIELDS - {"clientModifiedAt", "deviceId"}:
        raise Problem(422, "VALIDATION_FAILED", "计时字段无效")
    if "clientModifiedAt" in value and not valid_stamp(value["clientModifiedAt"]):
        raise Problem(422, "VALIDATION_FAILED", "修改时间无效")
    if "deviceId" in value and not short(value["deviceId"], 200):
        raise Problem(422, "VALIDATION_FAILED", "设备标识无效")
    timers = live(db, space, "timers")
    existing = next((timer for timer in timers if value.get("id") == timer["id"] or (value.get("sessionId") and value["sessionId"] == timer.get("sessionId"))), None)
    if existing:
        return write_data({"state": "existing", "timer": existing, "revision": existing["revision"], "conflictId": None}, space)
    timer_id, timer = new_timer(db, space, req.user, {key: item for key, item in value.items() if key in TIMER_FIELDS})
    stamp = iso()
    candidate = {
        "id": identifier(), "deviceId": value.get("deviceId") or None,
        "clientModifiedAt": value.get("clientModifiedAt") or stamp, "receivedAt": stamp,
        "revision": 0, "round": {**timer, "id": timer_id},
    }
    conflict = db.one("SELECT * FROM timer_conflicts WHERE space_id=? AND epoch=? AND state='open'", space["id"], space["epoch"])
    if conflict:
        candidates = json.loads(conflict["candidates"])
        if any(item["round"].get("sessionId") == timer["sessionId"] or item["round"]["id"] == timer_id for item in candidates):
            return write_data({
                "state": "existing", "timer": None, "conflictId": conflict["id"], "revision": conflict["revision"],
                "candidates": conflict_candidates(db, space, conflict),
            }, space)
        candidates.append(candidate)
        encoded = wire_json(candidates)
        revision = conflict["revision"] + 1
        db.run("UPDATE timer_conflicts SET candidates=?,revision=? WHERE id=?", encoded, revision, conflict["id"])
        conflict_event(db, space, conflict["id"], revision, "open")
        return write_data(conflict_view(db, space, {**conflict, "candidates": encoded, "revision": revision}), space, status=201)
    active = next((item for item in timers if item["status"] in ACTIVE_STATUSES), None)
    if not active:
        record = put(db, space, "timers", timer_id, timer)
        return write_data({"state": "created", "timer": record["data"], "revision": record["revision"]}, space, status=201)
    conflict_id = identifier()
    server = {
        "id": "server", "deviceId": None, "clientModifiedAt": active.get("clientModifiedAt") or active.get("createdAt"),
        "receivedAt": stamp, "revision": active["revision"], "round": active,
    }
    db.run(
        "INSERT INTO timer_conflicts(id,space_id,epoch,revision,state,candidates,created_at) VALUES(?,?,?,?,?,?,?)",
        conflict_id, space["id"], space["epoch"], 1, "open", wire_json([server, candidate]), stamp,
    )
    conflict_event(db, space, conflict_id, 1, "open")
    return write_data(conflict_view(db, space, round_conflict(db, space, conflict_id)), space, status=201)


@router.get(CONFLICT_PATH)
async def list_rounds(req: Authorized):
    rows = req.db.all(
        "SELECT * FROM timer_conflicts WHERE space_id=? AND epoch=? AND (state='open' OR (state='resolved' AND resolved_at>?)) ORDER BY rowid DESC",
        req.space["id"], req.space["epoch"], iso(now_ms() - 30 * DAY),
    )
    return data_response([conflict_view(req.db, req.space, row) for row in rows], space=req.space)


@router.get(CONFLICT_PATH + "/{id}")
async def get_round(req: Authorized):
    return data_response(conflict_view(req.db, req.space, round_conflict(req.db, req.space, req.param("id"))), space=req.space)


def settle_loser(db, space, candidate, settled_at):
    timer = candidate["round"]
    record = get_record(db, space, "timers", timer["id"])
    status, ended_at = timer["status"], settled_at
    remaining = remaining_at(timer, timestamp(settled_at))
    if status not in TERMINAL:
        status = "ended" if timer["durationSeconds"] > remaining else "cancelled"
    else:
        if status == "completed":
            remaining = 0
        if timestamp(timer.get("endedAt")) is not None:
            ended_at = timer["endedAt"]
    elapsed = max(0, timer["durationSeconds"] - remaining)
    session = None
    if elapsed:
        existing = get_record(db, space, "sessions", timer.get("sessionId") or timer["id"])
        if not existing:
            session = record_session(db, space, timer, elapsed, ended_at)
        elif not existing["deleted"]:
            session = existing["data"]
    base = record["data"] if record and not record["deleted"] else timer
    updates = {"status": status, "remainingSeconds": remaining, "deadlineAt": None, "endedAt": ended_at}
    if any(base.get(key) != item for key, item in updates.items()):
        base = put(db, space, "timers", timer["id"], {**base, **updates})["data"]
    return base, session


@router.post(CONFLICT_PATH + "/{id}/resolve")
@write
def resolve_round(req, space):
    db, body = req.db, req.body
    conflict = round_conflict(db, space, req.param("id"))
    if conflict["state"] != "open":
        raise Problem(409, "CONFLICT_ALREADY_RESOLVED", "计时冲突已处理")
    if not strict_equal(body.get("baseConflictRevision"), conflict["revision"]):
        raise Problem(409, "CONFLICT_STATE_CHANGED", "计时冲突已变化，请重新选择")
    candidates = conflict_candidates(db, space, conflict)
    versions = body.get("baseRounds")
    if not isinstance(versions, dict) or versions.keys() - {item["id"] for item in candidates}:
        raise Problem(422, "VALIDATION_FAILED", "计时段版本无效")
    if any(not strict_equal(versions.get(item["id"]), item["revision"]) for item in candidates):
        raise Problem(409, "CONFLICT_STATE_CHANGED", "计时段已变化，请重新选择")
    winner = next((item for item in candidates if item["id"] == body.get("selectedCandidateId")), None)
    if not winner:
        raise Problem(422, "VALIDATION_FAILED", "所选计时轮次不存在")
    timer = winner["round"]
    if timer["status"] not in ACTIVE_STATUSES:
        raise Problem(422, "WINNER_TIMER_FINISHED", "所选计时轮次已经结束，请选择仍在进行的一轮")
    stamp, losers, sessions = iso(), [], {}
    for item in candidates:
        if item["id"] != winner["id"]:
            loser, session = settle_loser(db, space, item, stamp)
            losers.append(loser)
            if session:
                sessions.setdefault(session["id"], session)
    if any(item["status"] in ACTIVE_STATUSES and item["id"] != timer["id"] for item in live(db, space, "timers")):
        raise Problem(409, "ACTIVE_TIMER_EXISTS", "已有其他计时轮次进行中，请重新选择")
    existing = get_record(db, space, "timers", timer["id"])
    value = {**timer, "deadlineAt": timer.get("deadlineAt") if timer["status"] == "running" else None}
    value.pop("endedAt", None)
    if not existing or existing["deleted"] or existing["data"] != value:
        value = put(db, space, "timers", timer["id"], value)["data"]
    revision = conflict["revision"] + 1
    db.run(
        "UPDATE timer_conflicts SET state='resolved',selected_candidate=?,resolved_at=?,revision=?,candidates=? WHERE id=?",
        winner["id"], stamp, revision, wire_json(conflict_candidates(db, space, conflict)), conflict["id"],
    )
    conflict_event(db, space, conflict["id"], revision, "resolved", winner["id"], stamp)
    return write_data({
        "winner": value, "loser": losers[0] if losers else None, "losers": losers,
        "session": next(iter(sessions.values()), None), "sessions": list(sessions.values()),
        "conflict": {"id": conflict["id"], "state": "resolved", "revision": revision, "selectedCandidate": winner["id"],
                     "resolvedAt": stamp, "expiresAt": iso(timestamp(stamp) + 30 * DAY)},
    }, space)


def require_timer(req):
    record = get_record(req.db, req.space, "timers", req.param("id"))
    if not record or record["deleted"]:
        raise Problem(404, "NOT_FOUND", "计时不存在")
    return record


@router.get("/{id}")
async def get_timer(req: Authorized):
    record = require_timer(req)
    return data_response(record["data"], space=req.space, etag=etag(record), meta={
        "connection": connection_for(req.db, req.space, record["data"], require_active=True),
    })


@router.post("")
@write
def create_timer(req, space):
    active = active_timer(req.db, space)
    if active:
        raise Problem(
            409, "ACTIVE_TIMER_EXISTS", "已有一轮专注正在进行",
            active={**active, "dataEpoch": space["epoch"]},
            hint={"method": "POST", "endpoint": "/focus-timers/round-conflicts"},
        )
    value = req.body.get("data") if req.body.get("data") is not None else req.payload
    timer_id, timer = new_timer(req.db, space, req.user, value)
    return timer_result(put(req.db, space, "timers", timer_id, timer), space, status=201)


def reconcile_candidate(db, space, current, candidate):
    source, original = candidate.get("data"), current["data"]
    if candidate.get("deleted") or not isinstance(source, dict):
        raise Problem(422, "INVALID_TIMER_CANDIDATE", "计时候选无效")
    if any(not strict_equal(source.get(key), original.get(key)) for key in ("sessionId", "durationSeconds", "timeZone")):
        raise Problem(422, "INVALID_TIMER_CANDIDATE", "计时编号、时长或时区不能改变")
    status, remaining = source.get("status"), source.get("remainingSeconds")
    if status not in ACTIVE_STATUSES + TERMINAL or not integer(remaining) or not 0 <= remaining <= original["durationSeconds"]:
        raise Problem(422, "INVALID_TIMER_CANDIDATE", "计时状态或剩余时长无效")
    if status == "completed" and remaining != 0:
        raise Problem(422, "INVALID_TIMER_CANDIDATE", "完成的计时不能有剩余时长")
    if status == "ended" and remaining == 0:
        raise Problem(422, "INVALID_TIMER_CANDIDATE", "提前结束需要剩余时长")
    if status == "running" and timestamp(source.get("deadlineAt")) is None:
        raise Problem(422, "INVALID_TIMER_CANDIDATE", "计时截止时间无效")
    if status in ACTIVE_STATUSES and any(timer["id"] != current["id"] and timer["status"] in ACTIVE_STATUSES for timer in live(db, space, "timers")):
        raise Problem(409, "ACTIVE_TIMER_EXISTS", "已有新的专注进行中，无法恢复旧计时")
    task_id = source.get("taskId")
    if task_id:
        if not isinstance(task_id, str):
            raise Problem(422, "INVALID_TASK", "计时关联的任务不存在")
        task = get_record(db, space, "tasks", task_id)
        if not task or task["deleted"]:
            raise Problem(422, "INVALID_TASK", "计时关联的任务不存在")
    value = {**original, "status": status, "remainingSeconds": remaining, "deadlineAt": source.get("deadlineAt") if status == "running" else None, "taskId": task_id or None}
    session_id = original.get("sessionId") or current["id"]
    existing = get_record(db, space, "sessions", session_id)
    elapsed = original["durationSeconds"] - remaining
    if status in ("completed", "ended"):
        ended_at = source.get("endedAt") or source.get("completedAt")
        if timestamp(ended_at) is None:
            raise Problem(422, "INVALID_TIMER_CANDIDATE", "结束时间无效")
        value["endedAt"] = ended_at
        if elapsed > 0:
            try:
                record_session(db, space, value, elapsed, ended_at)
            except Problem as error:
                raise Problem(422, "INVALID_TIMER_CANDIDATE", str(error)) from error
    else:
        value.pop("endedAt", None)
    if (status not in ("completed", "ended") or elapsed == 0) and existing and not existing["deleted"]:
        put(db, space, "sessions", session_id, existing["data"], deleted=True)
    return put(db, space, "timers", current["id"], value)


@router.post("/{id}/heartbeats")
async def heartbeat(req: Authorized):
    supplied = req.headers.get("X-Data-Epoch")
    if supplied is not None and supplied != req.space["epoch"]:
        raise Problem(410, "DATA_EPOCH_MISMATCH", "数据已重置，请重新同步")
    record = require_timer(req)
    with req.db.transaction():
        touch_device(req)
    return data_response({
        "timerId": record["id"], "timer": record["data"], "connection": connection_for(req.db, req.space, record["data"]),
    })


@router.post("/{id}/device-departures")
@write
def device_departure(req, space):
    body = req.body
    if "reason" in body and body["reason"] not in ("app-close", "logout", "unknown"):
        raise Problem(422, "VALIDATION_FAILED", "关闭原因无效")
    req.db.run("DELETE FROM device_activity WHERE device_id=? AND user_id=?", req.device["id"], req.user["id"])
    outcome = process_departure(req.db, space, req.device["id"], {**body, "timerId": req.param("id")})
    return write_data({**outcome, "connection": connection_for(req.db, space, active_timer(req.db, space))}, space)


@router.post("/{id}/reconciliations")
@write
def reconcile(req, space):
    db, body = req.db, req.body
    session_id, observed = body.get("sessionId"), body.get("observed")
    if not valid_timer_id(session_id):
        raise Problem(422, "VALIDATION_FAILED", "计时编号无效")
    if not isinstance(observed, dict) or observed.get("status") not in ACTIVE_STATUSES + TERMINAL:
        raise Problem(422, "VALIDATION_FAILED", "本机计时状态无效")
    if not number(observed.get("remainingSeconds")):
        raise Problem(422, "VALIDATION_FAILED", "剩余时长无效")
    occurred_at, ended_at = timestamp(observed.get("occurredAt")), timestamp(observed.get("endedAt"))
    if occurred_at is None:
        raise Problem(422, "VALIDATION_FAILED", "核对时间无效")
    if observed.get("endedAt") is not None and ended_at is None:
        raise Problem(422, "VALIDATION_FAILED", "结束时间无效")
    if "deviceId" in body and not short(body["deviceId"], 200):
        raise Problem(422, "VALIDATION_FAILED", "设备标识无效")
    timer = next((item for item in live(db, space, "timers") if session_id in (item.get("sessionId"), item["id"])), None)
    if not timer:
        raise Problem(404, "TIMER_NOT_FOUND", "计时不存在")
    touch_device(req)
    existing = get_record(db, space, "sessions", timer.get("sessionId") or timer["id"])
    session = existing["data"] if existing and not existing["deleted"] else None

    def result(outcome, value):
        return write_data({
            "outcome": outcome, "timer": value, "session": session, "connection": connection_for(db, space, value),
        })

    if timer["status"] in TERMINAL:
        return result("server_finished", timer)
    status = observed["status"]
    duration = timer["durationSeconds"]
    remaining = min(duration, max(0, math.floor(observed["remainingSeconds"] + 0.5)))
    if status not in TERMINAL:
        return result("in_sync" if abs(remaining - remaining_at(timer)) <= 5 else "needs_decision", timer)
    if status == "completed":
        remaining = 0
    if status == "ended" and remaining == 0:
        status = "completed"
    stamp = iso(ended_at if ended_at is not None else occurred_at)
    if status == "cancelled" or duration <= remaining:
        status, remaining = "cancelled", timer["remainingSeconds"]
    elif not session:
        session = record_session(db, space, timer, duration - remaining, stamp)
    value = {**timer, "status": status, "remainingSeconds": remaining, "deadlineAt": None}
    if status == "cancelled":
        value.pop("endedAt", None)
    else:
        value["endedAt"] = stamp
    return result("applied", put(db, space, "timers", timer["id"], value)["data"])


@router.patch("/{id}")
@write
def change_timer(req, space):
    record = get_record(req.db, space, "timers", req.param("id"))
    require_match(req, record)
    body = req.body
    if not isinstance(req.payload, dict) or body.keys() - {"action", "remainingSeconds", "deadlineAt", "clientOccurredAt"}:
        raise Problem(422, "VALIDATION_FAILED", "计时字段无效")
    if any(body.get(key) is not None and not valid_stamp(body[key]) for key in ("deadlineAt", "clientOccurredAt")):
        raise Problem(422, "VALIDATION_FAILED", "计时时间无效")
    value = record["data"].copy()
    if value["status"] not in ACTIVE_STATUSES:
        raise Problem(409, "TIMER_FINISHED", "计时已结束")
    action, remaining = body.get("action"), body.get("remainingSeconds")
    if remaining is None:
        remaining = value["remainingSeconds"]
    if not integer(remaining) or not 0 <= remaining <= value["durationSeconds"]:
        raise Problem(422, "VALIDATION_FAILED", "剩余时长无效")
    if action in ("complete", "finish"):
        updated, session = finish_timer(req.db, space, record, body.get("clientOccurredAt"), 0 if action == "complete" else remaining)
        return timer_result(updated, space, session=session)
    if action == "pause" and value["status"] == "running":
        value.update(status="paused", remainingSeconds=remaining, deadlineAt=None)
    elif action == "resume" and value["status"] == "paused":
        if timestamp(body.get("deadlineAt")) is None:
            raise Problem(422, "VALIDATION_FAILED", "截止时间无效")
        value.update(status="running", deadlineAt=body["deadlineAt"])
    elif action == "cancel":
        value.update(status="cancelled", deadlineAt=None)
    else:
        raise Problem(409, "INVALID_TIMER_TRANSITION", "计时状态无法执行该操作")
    return timer_result(put(req.db, space, "timers", record["id"], value), space)

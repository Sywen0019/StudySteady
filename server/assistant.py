import asyncio
import hmac
import json
import re
from hashlib import sha256

from fastapi import APIRouter
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from . import assistant_model, brief_model, brief_sources
from .briefs import evidence_documents
from .common import Problem, b64, digest, identifier, iso, local_date, now_ms, unb64, wire_json
from .http import Authorized, WriteResult, data_response, limit_model_requests, require_model_account, write
from .records import get_record, live


router = APIRouter(prefix="/assistant")
HISTORY_LIMIT = 50
RECENT_LIMIT = 12
RECENT_BUDGET = 10000
OLDER_BUDGET = 9000


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    historyGeneration: str = Field(min_length=1, max_length=100)


class Prompt(Input):
    question: str = Field(min_length=1, max_length=2000)


class Ask(Prompt):
    turnId: str = Field(pattern=r"^[a-zA-Z0-9_-]{1,100}$")
    taskToken: str | None = Field(default=None, max_length=4000)


class Preview(Prompt):
    taskIds: list[str] = Field(min_length=1, max_length=5)


class Append(Input):
    turn: dict
    receipt: str = Field(pattern=r"^[a-f0-9]{64}$")


def payload(req, cls):
    try:
        return cls.model_validate(req.payload)
    except ValidationError:
        raise Problem(422, "VALIDATION_FAILED", "请检查问答字段") from None


def canonical(value):
    if isinstance(value, dict):
        return {key: canonical(value[key]) for key in sorted(value)}
    if isinstance(value, list):
        return [canonical(item) for item in value]
    return value


def fingerprint(value):
    return digest(wire_json(canonical(value)))


def sign(req, purpose, value):
    key = req.request.app.state.cursor_secret.encode()
    message = wire_json([f"assistant-{purpose}", req.user["id"], req.space["epoch"], value])
    return hmac.new(key, message.encode(), sha256).hexdigest()


def history_generation(req):
    row = req.db.one("SELECT generation FROM assistant_history WHERE space_id=?", req.space["id"])
    return row["generation"] if row else digest(f"assistant-history:{req.space['epoch']}")


def require_generation(req, expected):
    if expected != history_generation(req):
        raise Problem(409, "ASSISTANT_HISTORY_CHANGED", "对话已清空或数据已重置，请刷新后重试")


def history_rows(req):
    rows = req.db.all("SELECT body FROM assistant_turns WHERE space_id=? ORDER BY seq DESC LIMIT ?", req.space["id"], HISTORY_LIMIT)
    return [json.loads(row["body"]) for row in reversed(rows)]


def recent_text(turn):
    answer = "\n".join([*(section["text"] for section in turn["sections"]), turn["message"]]).strip()
    return {"question": turn["question"], "answer": answer[:3000]}


def bounded_turns(rows, budget):
    selected = []
    for turn in reversed(rows):
        entry = recent_text(turn)
        cost = len(json.dumps(entry, ensure_ascii=False))
        if cost > budget:
            break
        selected.append(turn)
        budget -= cost
    return list(reversed(selected))


def context_for(rows, scope):
    scopes = {None, scope}
    rows = [turn for turn in rows if turn["scope"] in scopes]
    recent = bounded_turns(rows[-RECENT_LIMIT:], RECENT_BUDGET)
    older = rows[:len(rows) - len(recent)]
    older_ids = [turn["id"] for turn in older]
    prior, covered = "", []
    for turn in reversed(rows):
        memory = turn.get("memory")
        if not memory or not older_ids:
            continue
        ids = memory["covers"]
        # A checkpoint becomes invalid when any of its source turns is pruned.
        if ids and ids[0] in older_ids:
            start = older_ids.index(ids[0])
            if older_ids[start:start + len(ids)] == ids:
                prior, covered = memory["text"], ids
                older = older[start + len(ids):]
                break
    delta = bounded_turns(older, OLDER_BUDGET)
    if len(delta) < len(older):
        # Rebuild if the gap between the checkpoint and the latest history is too wide.
        prior, covered = "", []
    return {
        "prior_memory": prior,
        "older_context": [recent_text(turn) for turn in delta],
        "recent_context": [recent_text(turn) for turn in recent],
    }, covered + [turn["id"] for turn in delta]


def task_snapshot(req, ids):
    if len(ids) != len(set(ids)) or any(not key or len(key) > 200 for key in ids):
        raise Problem(422, "VALIDATION_FAILED", "请选择一至五条不同的任务")
    revisions, fields = [], []
    for key in ids:
        record = get_record(req.db, req.space, "tasks", key)
        if not record or record["deleted"]:
            raise Problem(404, "ASSISTANT_TASK_NOT_FOUND", "所选任务尚未同步或已经删除，请刷新后重选")
        task = record["data"]
        fields.append({name: task.get(name) for name in ("title", "status", "dueDate", "estimatedMinutes")})
        revisions.append(record["revision"])
    # Compare fields separately from row versions so edits outside the preview do not affect later continuity.
    scope = "task-" + fingerprint([ids, fields])
    return fields, revisions, scope


def preview_token(req, claims):
    blob = b64(wire_json(claims).encode())
    return f"{blob}.{sign(req, 'preview', blob)}"


def confirm_tasks(req, body, rows):
    stale = Problem(409, "ASSISTANT_PREVIEW_CHANGED", "任务或对话已变化，请重新预览并确认")
    try:
        blob, signature = body.taskToken.split(".", 1)
        if not hmac.compare_digest(signature, sign(req, "preview", blob)):
            raise stale
        claims = json.loads(unb64(blob))
        if (claims["expires"] < now_ms() or claims["grant"] != req.grant["id"] or
                claims["generation"] != body.historyGeneration or claims["question"] != digest(body.question)):
            raise stale
    except (ValueError, TypeError, KeyError) as error:
        raise stale from error
    try:
        tasks, revisions, scope = task_snapshot(req, claims["ids"])
    except Problem as error:
        raise stale from error
    context, covers = context_for(rows, scope)
    if fingerprint([revisions, scope, context, covers]) != claims["preview"]:
        raise stale
    return tasks, scope, context, covers


def metric_for(question):
    text = re.sub(r"[\s，。！？,.!?]", "", question)
    if re.fullmatch(r"(?:请问)?(?:我)?(?:今天|今日)(?:我)?(?:已)?(?:专注|学习)(?:了)?(?:多久|多长时间|多少分钟|多少小时)(?:了|呢|吗)?", text):
        return "focus"
    if re.fullmatch(r"(?:请问)?(?:我)?(?:今天|今日)(?:我)?(?:还)?(?:有)?(?:哪些|什么|几[个项])(?:待办(?:任务)?|任务)(?:呢|吗)?", text):
        return "today"
    if re.fullmatch(r"(?:请问)?(?:我)?(?:有)?(?:哪些|什么|几[个项])(?:已)?逾期(?:的)?任务(?:呢|吗)?", text):
        return "overdue"
    return None


def split_metrics(question):
    if metric := metric_for(question):
        return [metric], ""
    metrics, remaining = [], []
    for part in re.split(r"[，,；;。？?!！\n]+|并且|另外|以及|顺便", question):
        part = part.strip()
        if not part:
            continue
        if metric := metric_for(part):
            if metric not in metrics:
                metrics.append(metric)
        else:
            remaining.append(part)
    return (metrics, "，".join(remaining)) if metrics else ([], question)


def stats_sections(req, metric):
    today = local_date(req.user["timezone"], iso())
    if metric == "focus":
        minutes = sum(item["minutes"] for item in live(req.db, req.space, "sessions") if item["date"] == today)
        answer = f"今天已记录 {round(minutes, 1):g} 分钟专注。" if minutes else "今天还没有已同步的专注记录。"
    else:
        pending = [task for task in live(req.db, req.space, "tasks") if task["status"] != "done" and task.get("dueDate")]
        tasks = [task for task in pending if task["dueDate"] == today] if metric == "today" else [task for task in pending if task["dueDate"] < today]
        tasks.sort(key=lambda task: (task["dueDate"], task["id"]))
        label = "今日待办" if metric == "today" else "逾期任务"
        answer = f"{label}有 {len(tasks)} 项。" if tasks else f"暂无{label}。"
        if tasks:
            answer += "\n" + "\n".join(f"• {task['title'][:100]}（{task['dueDate']}）" for task in tasks[:8])
            if len(tasks) > 8:
                answer += "\n其余任务可在「项目与任务」查看。"
    return [{"kind": "personal", "text": answer, "citations": []}]


def needs_task_selection(question):
    return bool(re.search(r"我的(?:[\s今日今天逾期]*任务|待办|项目|学习计划|计划|专注(?:记录|时长|数据))|我(?:今天|本周|这周)?(?:该|要|还有|有哪些).{0,12}(?:任务|待办|先做|优先)|(?:这[些几个项]|第[一二三四五\d]+个)任务", question))


@router.get("/history")
async def read_history(req: Authorized):
    require_model_account(req)
    last = req.db.one("SELECT MAX(seq) AS seq FROM assistant_turns WHERE space_id=?", req.space["id"])["seq"]
    return data_response({"generation": history_generation(req), "lastSequence": last or 0, "turns": history_rows(req)}, space=req.space)


@router.post("/history")
@write
def append_history(req, space):
    require_model_account(req)
    body = payload(req, Append)
    require_generation(req, body.historyGeneration)
    try:
        signature = sign(req, "turn", [body.historyGeneration, fingerprint(body.turn)])
    except RecursionError:
        raise Problem(422, "ASSISTANT_INVALID_TURN", "无法验证此条问答记录") from None
    if not hmac.compare_digest(body.receipt, signature):
        raise Problem(422, "ASSISTANT_INVALID_TURN", "无法验证此条问答记录")
    req.db.run("INSERT OR IGNORE INTO assistant_turns(space_id,turn_id,body) VALUES(?,?,?)", space["id"], body.turn["id"], wire_json(body.turn))
    req.db.run("DELETE FROM assistant_turns WHERE space_id=? AND seq IN (SELECT seq FROM assistant_turns WHERE space_id=? ORDER BY seq DESC LIMIT -1 OFFSET ?)", space["id"], space["id"], HISTORY_LIMIT)
    return WriteResult(status=204)


@router.delete("/history")
@write
def clear_history(req, space):
    require_model_account(req)
    body = payload(req, Input)
    require_generation(req, body.historyGeneration)
    req.db.run("DELETE FROM assistant_turns WHERE space_id=?", space["id"])
    req.db.run("INSERT INTO assistant_history VALUES(?,?) ON CONFLICT(space_id) DO UPDATE SET generation=excluded.generation", space["id"], identifier())
    return WriteResult(status=204)


@router.post("/task-preview")
async def task_preview(req: Authorized):
    require_model_account(req)
    body = payload(req, Preview)
    require_generation(req, body.historyGeneration)
    ids = sorted(body.taskIds)
    tasks, revisions, scope = task_snapshot(req, ids)
    context, covers = context_for(history_rows(req), scope)
    claims = {
        "ids": ids, "grant": req.grant["id"], "generation": body.historyGeneration,
        "question": digest(body.question), "expires": now_ms() + 5 * 60_000,
        "preview": fingerprint([revisions, scope, context, covers]),
    }
    return data_response({"tasks": tasks, "context": context, "token": preview_token(req, claims)})


@router.post("/ask")
async def ask(req: Authorized):
    require_model_account(req)
    body = payload(req, Ask)
    require_generation(req, body.historyGeneration)
    metrics, question = split_metrics(body.question) if body.taskToken is None else ([], body.question)
    scope, memory = None, None
    if metrics and not question:
        result = {"status": "answered", "message": "来自当前账号已同步的数据", "sections": []}
    elif body.taskToken is None and needs_task_selection(question):
        result = {"status": "needs_tasks", "message": "请选择想讨论的任务，再确认发送内容。", "sections": []}
    else:
        rows = history_rows(req)
        tasks = []
        if body.taskToken is not None:
            tasks, scope, context, covers = confirm_tasks(req, body, rows)
        else:
            context, covers = context_for(rows, scope)
        limit_model_requests(req)
        hits = brief_sources.retrieve(req.db, question, limit=6)
        documents = evidence_documents(req.db, hits)
        model = req.request.app.state.brief_model
        try:
            result, summary = await asyncio.to_thread(assistant_model.generate, model, question, documents, context, tasks)
            if summary and covers:
                memory = {"text": summary, "covers": covers}
        except brief_model.Unconfigured:
            result = {"status": "unconfigured", "message": "学习助手尚未配置模型。你仍可查看网站操作指引。", "sections": []}
        except brief_model.ModelError as error:
            result = {"status": "failed", "message": str(error), "sections": []}
    if metrics:
        # Add account facts after the model returns, and keep the combined turn out of public context.
        scope, memory = "stats", None
        result["sections"] = [section for metric in metrics for section in stats_sections(req, metric)] + result["sections"]
        if result["status"] in ("unconfigured", "failed"):
            result["status"] = "insufficient_evidence"
    if result["status"] in ("needs_tasks", "unconfigured", "failed"):
        return data_response({**result, "turn": None, "receipt": None})
    current = req.db.one("SELECT epoch FROM spaces WHERE id=?", req.space["id"])
    if not current or current["epoch"] != req.space["epoch"]:
        raise Problem(409, "DATA_EPOCH_MISMATCH", "数据已重置，请重新同步")
    require_generation(req, body.historyGeneration)
    turn = {**result, "id": body.turnId, "question": body.question, "createdAt": iso(), "scope": scope, "memory": memory}
    return data_response({**result, "turn": turn, "receipt": sign(req, "turn", [body.historyGeneration, fingerprint(turn)])})

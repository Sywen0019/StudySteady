import json

import pytest
from fastapi.testclient import TestClient

from server.app import create_app
from server.assistant import OLDER_BUDGET, RECENT_BUDGET, context_for
from server.assistant_model import SITE_DOCS
from server.common import iso, local_date


BASE = "/api/v1"
ASSISTANT = BASE + "/assistant"
PASSWORD = "test-password-only"


class Model:
    model = "assistant-test-model"

    def __init__(self):
        self.calls = []
        self.reply = None

    def complete(self, messages):
        contents = json.loads(messages[1]["content"])
        self.calls.append(contents)
        if self.reply is not None:
            return self.reply(messages, contents), {}
        kind = "personal" if contents.get("confirmed_tasks") else "general"
        old = contents["older_context"]
        memory = contents["prior_memory"] or (old[0]["question"] if old else "")
        return {"status": "answered", "sections": [{"kind": kind, "text": "这是测试回答"}], "memory": memory}, {}


@pytest.fixture
def environment():
    app = create_app(db_path=":memory:", env={"DEV_MAILBOX_PORT": "0"})
    model = app.state.brief_model = Model()
    with TestClient(app) as client:
        yield client, model


def register(client, username="assistant_student", mode="register"):
    response = client.post(f"{BASE}/auth/{mode}", json={"username": username, "password": PASSWORD, "timeZone": "Asia/Shanghai"})
    assert response.status_code in (200, 201), response.text
    return {"X-Account-Id": response.json()["data"]["account"]["id"]}


def history(client, headers):
    response = client.get(ASSISTANT + "/history", headers=headers)
    assert response.status_code == 200, response.text
    body = response.json()
    return body["data"], body["meta"]["dataEpoch"]


def ask(client, headers, info, question, turn_id="turn", **extra):
    return client.post(ASSISTANT + "/ask", json={"historyGeneration": info["generation"], "question": question, "turnId": turn_id, **extra}, headers=headers)


def append(client, headers, info, epoch, result, operation):
    return client.post(ASSISTANT + "/history", json={"historyGeneration": info["generation"], "turn": result["turn"], "receipt": result["receipt"]}, headers={**headers, "X-Data-Epoch": epoch, "Idempotency-Key": operation})


def data(response, code=200):
    assert response.status_code == code, response.text
    return response.json()["data"]


def test_formal_accounts_gate_both_model_entry_points(environment):
    client, model = environment
    inputs = {"question": "你好", "turnId": "one", "historyGeneration": "missing"}
    brief = {"document_id": "example", "question": "Python 是什么"}
    assert client.post(ASSISTANT + "/ask", json=inputs).status_code == 401
    assert client.post(BASE + "/briefs/ask", json=brief).status_code == 401
    assert client.get(BASE + "/briefs/catalog").status_code == 200
    demo = data(client.post(BASE + "/demo/experiences"), 201)
    headers = {"X-Account-Id": demo["accounts"][0]["id"]}
    assert client.post(ASSISTANT + "/ask", json=inputs, headers=headers).status_code == 403
    assert client.post(BASE + "/briefs/ask", json=brief, headers=headers).status_code == 403
    assert client.get(ASSISTANT + "/history", headers=headers).status_code == 403
    auth = register(client)
    info, _ = history(client, auth)
    cookie = client.cookies.get("studysteady_device")
    register(client, mode="login")
    response = client.post(ASSISTANT + "/ask", json={**inputs, "historyGeneration": info["generation"]}, headers={**auth, "Cookie": f"studysteady_device={cookie}"})
    assert response.status_code == 401
    assert not model.calls


def test_personal_stats_and_confirmed_task_fields(environment):
    client, model = environment
    headers = register(client)
    info, epoch = history(client, headers)
    today = local_date("Asia/Shanghai", iso())
    upcoming = {"id": "today-task", "title": "复习离散数学", "description": "个人笔记不可发送", "dueDate": today, "estimatedMinutes": 35}
    write = {**headers, "X-Data-Epoch": epoch}
    first = client.post(BASE + "/tasks", json=upcoming, headers={**write, "Idempotency-Key": "add-today"})
    assert first.status_code == 201, first.text
    stats = data(ask(client, headers, info, "我今天有哪些待办？", "stats"))
    assert "复习离散数学" in stats["sections"][0]["text"]
    assert append(client, headers, info, epoch, stats, "save-stats").status_code == 204
    assert not model.calls

    question = "帮我安排我的任务"
    assert data(ask(client, headers, info, question))["status"] == "needs_tasks"
    choose = {"historyGeneration": info["generation"], "question": question, "taskIds": [upcoming["id"]]}
    preview = data(client.post(ASSISTANT + "/task-preview", json=choose, headers=headers))
    assert preview["tasks"] == [{"title": upcoming["title"], "status": "todo", "dueDate": today, "estimatedMinutes": 35}]
    assert not model.calls
    update = client.patch(BASE + "/tasks/today-task", json={"changes": {"estimatedMinutes": 40}}, headers={**write, "Idempotency-Key": "update-today", "If-Match": first.headers["etag"]})
    assert update.status_code == 200, update.text
    assert ask(client, headers, info, question, taskToken=preview["token"]).status_code == 409
    assert not model.calls

    preview = data(client.post(ASSISTANT + "/task-preview", json=choose, headers=headers))
    confirmed = data(ask(client, headers, info, question, "personal", taskToken=preview["token"]))
    assert confirmed["sections"][0]["kind"] == "personal"
    assert model.calls[-1]["confirmed_tasks"] == preview["tasks"]
    assert preview["tasks"][0]["estimatedMinutes"] == 40
    serialized = json.dumps(model.calls[-1], ensure_ascii=False)
    for private in (upcoming["id"], upcoming["description"], headers["X-Account-Id"]):
        assert private not in serialized
    assert append(client, headers, info, epoch, confirmed, "save-personal").status_code == 204
    follow_up = {**choose, "question": "如何分成两段学习？"}
    next_preview = data(client.post(ASSISTANT + "/task-preview", json=follow_up, headers=headers))
    assert [item["question"] for item in next_preview["context"]["recent_context"]] == [question]

    general = data(ask(client, headers, info, "什么是图论？", "public"))
    assert general["status"] == "answered"
    assert not model.calls[-1]["recent_context"]
    assert "confirmed_tasks" not in model.calls[-1]
    assert upcoming["title"] not in json.dumps(model.calls[-1], ensure_ascii=False)
    assert append(client, headers, info, epoch, general, "save-public").status_code == 204
    with_public = data(client.post(ASSISTANT + "/task-preview", json=follow_up, headers=headers))
    assert [item["question"] for item in with_public["context"]["recent_context"]] == [question, "什么是图论？"]

    mixed = data(ask(client, headers, info, "我今天有哪些待办，另外怎么学习图论？", "mixed"))
    assert [section["kind"] for section in mixed["sections"]] == ["personal", "general"]
    assert "复习离散数学" in mixed["sections"][0]["text"]
    assert model.calls[-1]["question"] == "怎么学习图论"
    assert upcoming["title"] not in json.dumps(model.calls[-1], ensure_ascii=False)

    other_headers = register(client, "another_student")
    other, _ = history(client, other_headers)
    assert not other["turns"]
    assert client.post(ASSISTANT + "/task-preview", json={**choose, "historyGeneration": other["generation"]}, headers=other_headers).status_code == 404
    assert ask(client, other_headers, other, question, taskToken=preview["token"]).status_code == 409


def test_long_context_and_cross_device_history(environment):
    client, model = environment
    headers = register(client)
    info, epoch = history(client, headers)
    for index in range(15):
        key = f"turn-{index}"
        question = "每次复习限制为五分钟" if index == 0 else f"学习追问 {index}"
        result = data(ask(client, headers, info, question, key))
        assert append(client, headers, info, epoch, result, key).status_code == 204
    assert len(model.calls[-1]["recent_context"]) == 12
    assert model.calls[-1]["prior_memory"] == "每次复习限制为五分钟"
    assert all(len(call["recent_context"]) <= 12 for call in model.calls)

    first_cookie = client.cookies.get("studysteady_device")
    client.cookies.clear()
    other = register(client, mode="login")
    second_cookie = client.cookies.get("studysteady_device")
    headers["Cookie"] = f"studysteady_device={first_cookie}"
    other["Cookie"] = f"studysteady_device={second_cookie}"
    shared, _ = history(client, other)
    assert len(shared["turns"]) == 15
    a = data(ask(client, headers, info, "设备一追加", "device-a"))
    b = data(ask(client, other, shared, "设备二追加", "device-b"))
    assert append(client, headers, info, epoch, a, "device-a").status_code == 204
    assert append(client, other, shared, epoch, b, "device-b").status_code == 204
    assert append(client, headers, info, epoch, a, "device-a").status_code == 204
    assert len(history(client, headers)[0]["turns"]) == 17
    pending = data(ask(client, headers, info, "旧设备待同步", "pending"))
    clear = client.request("DELETE", ASSISTANT + "/history", json={"historyGeneration": info["generation"]}, headers={**other, "X-Data-Epoch": epoch, "Idempotency-Key": "clear"})
    assert clear.status_code == 204
    empty, _ = history(client, headers)
    assert not empty["turns"] and empty["generation"] != info["generation"]
    assert append(client, headers, info, epoch, pending, "pending").status_code == 409
    assert data(ask(client, headers, empty, "新的问题"))["status"] == "answered"
    assert not model.calls[-1]["prior_memory"] and not model.calls[-1]["recent_context"]


def test_site_links_are_verified_and_fabricated_quotes_get_repaired(environment):
    client, model = environment
    headers = register(client)
    info, _ = history(client, headers)
    guide = SITE_DOCS[-1]

    def reply(messages, contents):
        assert any(doc["id"] == guide["id"] for doc in contents["site_guides"])
        quote = "假引文" if len(messages) == 2 else guide["paragraphs"][0]["text"]
        return {"status": "answered", "sections": [{"kind": "site", "text": "从偏好设置导出 JSON 备份。", "citations": [{"document_id": guide["id"], "version": "1", "paragraph_id": "1", "quote": quote, "url": "https://irrelevant.invalid"}]}]}

    model.reply = reply
    result = data(ask(client, headers, info, "怎么在 StudySteady 导出备份？"))
    assert result["sections"][0]["citations"][0]["url"] == "/settings"
    assert len(model.calls) == 2


def test_memory_budget_and_pruned_checkpoint():
    turns = [{
        "id": f"turn-{n}", "scope": None, "question": "问题" * 800,
        "sections": [{"text": "回答" * 1400}], "message": "",
    } for n in range(50)]
    turns[-1]["memory"] = {"text": "只能保留现有对话内的内容", "covers": ["pruned", "turn-0"]}
    context, ids = context_for(turns, None)
    assert not context["prior_memory"]
    assert "pruned" not in ids
    assert len(context["recent_context"]) < 12
    for key, budget in (("recent_context", RECENT_BUDGET), ("older_context", OLDER_BUDGET)):
        assert sum(len(json.dumps(item, ensure_ascii=False)) for item in context[key]) <= budget


def test_history_retains_fifty_turns_and_follows_account_reset(environment):
    client, model = environment
    headers = register(client)
    info, epoch = history(client, headers)
    for index in range(51):
        key = f"stats-{index}"
        result = data(ask(client, headers, info, "今天专注了多久？", key))
        assert append(client, headers, info, epoch, result, key).status_code == 204
    recent, _ = history(client, headers)
    assert [turn["id"] for turn in recent["turns"]] == [f"stats-{index}" for index in range(1, 51)]
    assert not model.calls
    snapshot = client.get(BASE + "/sync/snapshot", headers=headers).json()
    cleared = client.post(BASE + "/data/clear", json={"expectedDataRevision": snapshot["meta"]["dataRevision"]}, headers={
        **headers, "X-Data-Epoch": epoch, "Idempotency-Key": "reset-account",
    })
    assert cleared.status_code == 200, cleared.text
    reset, replacement_epoch = history(client, headers)
    assert replacement_epoch != epoch and not reset["turns"]
    assert append(client, headers, info, epoch, result, "late-answer").status_code == 409

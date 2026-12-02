import json
from contextlib import closing
from time import sleep
from urllib.error import HTTPError

import pytest
from fastapi.testclient import TestClient

from server import __main__, brief_model, brief_sources, deepseek
from server.app import create_app
from server.database import migrate, open_database


KEY_ONLY = {"DEEPSEEK_API_KEY": "key-for-tests-only"}
OFFICIAL = "https://blog.python.org/fixture-release"
NEW_ARTICLE = "https://blog.python.org/fixture-typing"
INITIAL_TEXT = "Python is a programming language intended for accessible software development."
SUPPLEMENT_TEXT = "Typing Protocol supports structural subtyping through duck typing."


def completion(value, **choice):
    content = value if isinstance(value, str) else json.dumps(value)
    return {"choices": [{"message": {"content": content}, **choice}], "usage": {"total_tokens": 23}}


def test_key_only_sets_model_defaults_and_recovers_blank_json():
    calls = []

    def transport(url, headers, body):
        calls.append((url, headers, body))
        return completion("  " if len(calls) == 1 else {"text": "ok"})

    model = brief_model.ModelClient(KEY_ONLY, transport)
    result, usage = model.complete([{"role": "system", "content": "Output JSON."}])
    assert result == {"text": "ok"} and usage == {"total_tokens": 23}
    assert len(calls) == 2
    url, headers, body = calls[0]
    assert url == "https://api.deepseek.com/chat/completions"
    assert headers["Authorization"] == "Bearer key-for-tests-only"
    assert body["model"] == "deepseek-flash"
    assert body["response_format"] == {"type": "json_object"}
    assert body["thinking"] == {"type": "disabled"} and body["max_tokens"] == 4096
    assert "tools" not in body


def test_complete_custom_model_precedes_defaults_without_reusing_deepseek_key():
    config = {**KEY_ONLY, "STUDYSTEADY_LLM_BASE_URL": "https://other.example/v1", "STUDYSTEADY_LLM_MODEL": "custom"}
    assert brief_model.ModelClient(config).base_url == deepseek.BASE_URL
    model = brief_model.ModelClient({**config, "STUDYSTEADY_LLM_API_KEY": "other-key"})
    assert (model.base_url, model.model, model.key) == ("https://other.example/v1", "custom", "other-key")


@pytest.mark.parametrize("status, message", [(401, "API Key 无效"), (402, "余额不足"), (429, "请求过于频繁")])
def test_provider_failures_do_not_reveal_response_or_retry_billing_errors(status, message):
    calls = []

    def rejected(url, *_args, **_kwargs):
        calls.append(url)
        raise HTTPError(url, status, "key-for-tests-only", {}, None)

    with pytest.raises(brief_model.ModelError, match=message) as model_error:
        brief_model.ModelClient(KEY_ONLY, rejected).complete([])
    with pytest.raises(brief_sources.SearchUnavailable, match=message) as search_error:
        brief_sources.DeepSeekSearch(KEY_ONLY, rejected).search("verified public query")
    assert len(calls) == 2 and "key-for-tests-only" not in str(model_error.value) + str(search_error.value)


def test_search_limits_and_empty_result():
    def transport(url, headers, body, *, timeout):
        assert url == "https://api.deepseek.com/v1/tools/search"
        assert headers["Authorization"] == "Bearer key-for-tests-only"
        assert body == {"query": "🐍" * 128, "count": 10, "need_content": False}
        assert timeout == 12
        return {"results": []}

    search = brief_sources.DeepSeekSearch(KEY_ONLY, transport)
    assert search.search("🐍" * 128) == []
    with pytest.raises(brief_sources.SearchUnavailable, match="128"):
        search.search("🐍" * 129)


def test_cli_loads_a_single_key_from_dotenv(tmp_path, monkeypatch):
    (tmp_path / ".env").write_text("DEEPSEEK_API_KEY=key-for-tests-only\n", encoding="utf-8-sig")
    monkeypatch.delenv("NODE_ENV", raising=False)
    # Declare an absent original value so pytest restores the environment after load_dotenv.
    monkeypatch.setenv("DEEPSEEK_API_KEY", "")
    monkeypatch.delenv("DEEPSEEK_API_KEY")
    monkeypatch.setattr(__main__, "ROOT", tmp_path)
    monkeypatch.setattr(__main__.sys, "argv", ["server", "serve"])
    loaded = []
    monkeypatch.setattr(__main__, "serve", lambda _: loaded.append(brief_sources.DeepSeekSearch().key))
    assert __main__.main() == 0 and loaded == [KEY_ONLY["DEEPSEEK_API_KEY"]]


def model_answer(body):
    content = json.loads(body["messages"][1]["content"])
    if "site_guides" in content:
        return completion({"status": "answered", "sections": [{"kind": "general", "text": "测试回答"}]})
    document = content["documents"][0]
    paragraph = document["paragraphs"][0]
    citation = {"document_id": document["id"], "version": document["version"], "paragraph_id": paragraph["id"], "quote": paragraph["text"]}
    return completion({"text": "测试摘要", "claims": [{"text": "已依据正文回答", "citations": [citation]}], "gap": ""})


def test_real_routes_with_provider_transport_fixture(tmp_path, monkeypatch):
    path = str(tmp_path / "brief.sqlite")
    calls, reads = [], []

    def transport(url, headers, body, *, timeout):
        assert headers["Authorization"] == "Bearer key-for-tests-only"
        calls.append((url, body))
        if url == deepseek.SEARCH_URL:
            return {"results": [
                {"url": "https://other.example/tracker", "title": "foreign article"},
                {"url": NEW_ARTICLE, "title": "Typing Protocol", "summary": "DO NOT CITE"},
                {"url": NEW_ARTICLE + "?utm_source=test", "title": "Duplicate"},
            ]}
        return model_answer(body)

    def fetch(url):
        reads.append(url)
        assert url == NEW_ARTICLE
        return f"<p>{SUPPLEMENT_TEXT}</p>".encode()

    monkeypatch.setattr(deepseek, "post_json", transport)
    monkeypatch.setattr(brief_sources, "fetch_url", fetch)
    with closing(open_database(path)) as db:
        migrate(db)
        doc = brief_sources.save_document(db, brief_sources.SOURCES[0], {"url": OFFICIAL, "entry_id": "official", "title": "Python"}, f"<p>{INITIAL_TEXT}</p>".encode())
    with TestClient(create_app(db_path=path, env={**KEY_ONLY, "DEV_MAILBOX_PORT": "0", "NODE_ENV": "test"})) as client:
        registered = client.post("/api/v1/auth/register", json={"username": "deepseek_test", "password": "test-password-only"})
        headers = {"X-Account-Id": registered.json()["data"]["account"]["id"]}
        history = client.get("/api/v1/assistant/history", headers=headers).json()["data"]
        assistant = client.post("/api/v1/assistant/ask", json={"historyGeneration": history["generation"], "turnId": "one", "question": "什么是递归？"}, headers=headers)
        assert assistant.json()["data"]["status"] == "answered"
        args = {"document_id": doc["id"], "question": "Python 编程语言", "allow_web": True, "search_query": "Typing Protocol"}
        local = client.post("/api/v1/briefs/ask", json=args, headers=headers).json()
        assert local["status"] == "answered" and not any(url == deepseek.SEARCH_URL for url, _ in calls)
        too_long = client.post("/api/v1/briefs/ask", json={**args, "search_query": "🐍" * 129}, headers=headers)
        assert too_long.status_code == 422
        web = client.post("/api/v1/briefs/ask", json={**args, "question": "鸭子类型如何实现结构化子类型？"}, headers=headers).json()
        assert web["status"] == "answered"
        assert [body for url, body in calls if url == deepseek.SEARCH_URL] == [{"query": "Typing Protocol", "count": 10, "need_content": False}]
        assert reads == [NEW_ARTICLE]
        assert web["claims"][0]["citations"][0]["quote"] == SUPPLEMENT_TEXT
        assert web["search_results"] == [{"url": NEW_ARTICLE, "title": "Typing Protocol"}]
        assert "DO NOT CITE" not in json.dumps(calls)


def test_startup_seeds_only_missing_sources_and_summaries(tmp_path, monkeypatch):
    path = str(tmp_path / "starter.sqlite")
    reads = []
    models = []

    def fetch(url):
        reads.append(url)
        for source in brief_sources.SOURCES:
            article = f"https://{source['host']}/fixture-release"
            if url == source["url"]:
                return f'<feed><entry><id>official</id><title>{source["name"]}</title><link href="{article}"/></entry></feed>'.encode()
            if url == article:
                return f"<p>{INITIAL_TEXT}</p>".encode()
        raise AssertionError(url)

    def transport(url, headers, body, *, timeout):
        models.append(body["model"])
        return model_answer(body)

    monkeypatch.setattr(brief_sources, "fetch_url", fetch)
    monkeypatch.setattr(deepseek, "post_json", transport)
    env = {**KEY_ONLY, "DEV_MAILBOX_PORT": "0"}
    with TestClient(create_app(db_path=path, env=env)) as client:
        for _ in range(100):
            catalog = client.get("/api/v1/briefs/catalog").json()
            if not catalog["preparing"]:
                break
            sleep(0.01)
        assert not catalog["preparing"]
        assert len(catalog["documents"]) == 2
        assert all(doc["summary"]["status"] == "ready" for doc in catalog["documents"])
    assert len(reads) == 4 and models == ["deepseek-flash", "deepseek-flash"]
    from server.briefs import bootstrap_catalog

    bootstrap_catalog(path, brief_model.ModelClient(env))
    assert len(reads) == 4 and len(models) == 2

import json
import sqlite3

from server.brief_model import ModelClient, answer, summarize

DOC = {"id": "doc1", "version": "v1", "title": "Python", "url": "https://blog.python.org/test", "paragraphs": [{"id": "1", "text": "Python is a programming language."}]}
CITE = {"document_id": "doc1", "version": "v1", "paragraph_id": "1", "quote": "Python is a programming language."}
VALID = {"text": "Python 是一种编程语言。", "claims": [{"text": "Python 是一种编程语言。", "citations": [CITE]}], "gap": ""}


def fake(responses, calls):
    def transport(url, headers, body):
        calls.append((url, headers, body))
        item = responses.pop(0)
        return {"choices": [{"message": {"content": json.dumps(item)}}], "usage": {"total_tokens": 12}}
    return ModelClient({"STUDYSTEADY_LLM_BASE_URL": "https://model.example/v1", "STUDYSTEADY_LLM_MODEL": "model", "STUDYSTEADY_LLM_API_KEY": "secret"}, transport)


def test_summary_cache_and_public_only():
    calls = []
    db = sqlite3.connect(":memory:")
    db.execute("CREATE TABLE brief_model_cache (cache_key TEXT PRIMARY KEY, result_json TEXT NOT NULL)")
    doc = dict(DOC, private_note="do not send")
    client = fake([VALID], calls)
    first = summarize(doc, db, client)
    second = summarize(doc, db, client)
    assert first["status"] == "ready" and not first["cached"]
    assert second["cached"] and len(calls) == 1
    assert "do not send" not in json.dumps(calls[0][2])
    assert "secret" not in db.execute("SELECT result_json FROM brief_model_cache").fetchone()[0]
    assert first["claims"][0]["citations"][0]["url"] == DOC["url"]


def test_bad_quote_corrected_once():
    calls = []
    bad = {"claims": [{"text": "说法", "citations": [dict(CITE, quote="fabricated")]}], "gap": ""}
    result = answer("是什么？", [DOC], fake([bad, VALID], calls))
    assert result["status"] == "answered" and len(calls) == 2
    assert "摘录不是段落原文" in calls[1][2]["messages"][-1]["content"]
    assert result["usage"]["total_tokens"] == 24


def test_invalid_after_repair_never_publishes():
    calls = []
    bad = {"claims": [{"text": "说法", "citations": [dict(CITE, version="wrong")]}], "gap": ""}
    result = answer("是什么？", [DOC], fake([bad, bad], calls))
    assert result["status"] == "failed" and result["claims"] == []
    assert len(calls) == 2


def test_no_evidence_and_unconfigured():
    assert answer("问题", [])['status'] == 'insufficient_evidence'
    client = ModelClient({})
    assert summarize(DOC, client=client)["status"] == "unconfigured"
    assert answer("问题", [DOC], client)["status"] == "unconfigured"


def test_model_invalid_json_and_transport_failure():
    def bad_json(url, headers, body):
        return {"choices": [{"message": {"content": "not json"}}]}
    def offline(url, headers, body):
        raise OSError("secret error")
    env = {"STUDYSTEADY_LLM_BASE_URL": "https://model.example/v1", "STUDYSTEADY_LLM_MODEL": "model", "STUDYSTEADY_LLM_API_KEY": "secret"}
    assert summarize(DOC, client=ModelClient(env, bad_json))["status"] == "failed"
    result = summarize(DOC, client=ModelClient(env, offline))
    assert result["status"] == "failed" and "secret" not in str(result)

from fastapi.testclient import TestClient

from server.app import create_app
from server import brief_sources
from server.database import open_database, migrate


class Model:
    model = "test-model"

    def complete(self, messages):
        import json
        data = json.loads(messages[1]["content"])
        doc = data["documents"][0]
        paragraph = doc["paragraphs"][0]
        return {"claims": [{"text": "资料支持这一结论。", "citations": [{"document_id": doc["id"], "version": doc["version"], "paragraph_id": paragraph["id"], "quote": paragraph["text"]}]}], "gap": ""}, {}


def seed(path):
    db = open_database(path)
    migrate(db)
    doc = brief_sources.save_document(db, brief_sources.SOURCES[0], {"url": "https://blog.python.org/a", "title": "Python", "entry_id": "a"}, b"<p>Python is a programming language.</p>")
    db.close()
    return doc


def register(client):
    response = client.post("/api/v1/auth/register", json={"username": "brief_student", "password": "test-password-only"})
    assert response.status_code == 201
    return {"X-Account-Id": response.json()["data"]["account"]["id"]}


def test_local_hit_and_single_web_search(monkeypatch, tmp_path):
    path = str(tmp_path / "brief.sqlite")
    doc = seed(path)
    app = create_app(db_path=path, env={"DEV_MAILBOX_PORT": "0"})
    with TestClient(app) as client:
        headers = register(client)
        app.state.brief_model = Model()
        search = brief_sources.FixtureSearch([{"url": "https://blog.python.org/b"}])
        app.state.brief_search = search
        base = {"document_id": doc["id"], "question": "Python 编程语言", "allow_web": True, "search_query": "public query"}
        answer = client.post("/api/v1/briefs/ask", json=base, headers=headers).json()
        assert answer["status"] == "answered" and not search.calls
        cite = answer["claims"][0]["citations"][0]
        assert cite["quote"] == "Python is a programming language."
        assert cite["url"] == doc["url"]
        monkeypatch.setattr(brief_sources, "fetch_url", lambda url: b"<p>Quantumzzzz describes a public discovery.</p>")
        answer = client.post("/api/v1/briefs/ask", json={**base, "question": "Quantumzzzz"}, headers=headers).json()
        assert answer["status"] == "answered" and search.calls == ["public query"]
        assert answer["steps"].count("web_search") == 1
        assert answer["claims"][0]["citations"][0]["url"] == "https://blog.python.org/b"
        assert client.get("/api/v1/briefs/catalog").status_code == 200


def test_missing_evidence_and_unconfigured_search(tmp_path):
    path = str(tmp_path / "brief.sqlite")
    doc = seed(path)
    app = create_app(db_path=path, env={"DEV_MAILBOX_PORT": "0"})
    with TestClient(app) as client:
        headers = register(client)
        payload = {"document_id": doc["id"], "question": "quantumzzzz", "allow_web": False, "search_query": ""}
        assert client.post("/api/v1/briefs/ask", json=payload, headers=headers).json()["status"] == "insufficient_evidence"
        result = client.post("/api/v1/briefs/ask", json={**payload, "allow_web": True, "search_query": "public query"}, headers=headers).json()
        assert result["status"] == "search_failed"


def test_import_merges_briefs_and_preserves_old_backups():
    from server.transfer import merge_brief
    current = {"preferences": {"topics": ["python"], "sources": [], "excludeWords": [], "projectTopics": {"existing": ["vue"]}}, "days": {"2026-12-02": ["one"]}, "feedback": {"one": {"favorite": True}}, "documents": [{"id": "one", "title": "old"}]}
    incoming = {"preferences": {"topics": ["python", "vue"], "sources": ["python"], "excludeWords": [], "projectTopics": {"old-project": ["python"]}}, "days": {"2026-12-02": ["two", "three", "four"]}, "feedback": {"one": {"favorite": False}, "two": {"read": True}}, "documents": [{"id": "one", "title": "new"}, {"id": "two"}]}
    result = merge_brief(current, incoming, {"old-project": "new-project"})
    assert result["preferences"]["topics"] == ["python", "vue"]
    assert result["preferences"]["projectTopics"]["new-project"] == ["python"]
    assert result["days"]["2026-12-02"] == ["one", "two", "three"]
    assert result["feedback"]["one"]["favorite"] is True
    assert result["documents"][0]["title"] == "old"
    assert merge_brief(current, None, {}) == current

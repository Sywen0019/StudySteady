from unittest.mock import MagicMock

import httpx
import pytest
from fastapi.testclient import TestClient

from server.app import api_operations, create_app
from server.common import local_date
from server.config import Configuration, production_config, resolve_trust_proxy
from server.mail import create_mailer


PRODUCTION = {
    "NODE_ENV": "production", "MAIL_MODE": "smtp", "SMTP_HOST": "smtp.mailprovider.cn",
    "SMTP_PORT": "587", "SMTP_USER": "robot", "SMTP_PASSWORD": "test-only",
    "SMTP_FROM": "StudySteady <robot@mail.studysteady.cn>", "APP_PUBLIC_URL": "https://study.example.org/",
    "TRUST_PROXY": "1",
}


def test_development_security_headers():
    with TestClient(create_app(db_path=":memory:", env={"DEV_MAILBOX_PORT": "0"})) as client:
        response = client.get("/api/v1/auth/session")
        assert response.status_code == 200
        assert response.headers["x-content-type-options"] == "nosniff"
        assert response.headers["referrer-policy"] == "strict-origin-when-cross-origin"
        assert response.headers["x-frame-options"] == "DENY"
        assert "geolocation=()" in response.headers["permissions-policy"]
        assert "strict-transport-security" not in response.headers


def test_production_security_headers(monkeypatch):
    monkeypatch.delenv("NODE_ENV", raising=False)
    with TestClient(create_app(db_path=":memory:", env=PRODUCTION)) as client:
        response = client.get("/api/v1/auth/session")
        assert response.headers["x-content-type-options"] == "nosniff"
        assert response.headers["strict-transport-security"].startswith("max-age=")
    monkeypatch.setenv("DEV_MAILBOX_PORT", "0")
    monkeypatch.setenv("MAIL_MODE", "local")
    monkeypatch.setenv("STUDYSTEADY_DB_PATH", ":memory:")
    with TestClient(create_app()) as client:
        response = client.get("/api/v1/auth/session")
        assert "strict-transport-security" not in response.headers
        assert response.headers["x-frame-options"] == "DENY"


def test_proxy_configuration():
    for environment in ({}, {"TRUST_PROXY": ""}, {"TRUST_PROXY": "false"}, {"TRUST_PROXY": "0"}):
        assert resolve_trust_proxy(environment) is False
    assert resolve_trust_proxy({"TRUST_PROXY": "true"}) is True
    assert resolve_trust_proxy({"TRUST_PROXY": "1"}) == 1
    assert resolve_trust_proxy({"TRUST_PROXY": "loopback"}) == "loopback"
    assert resolve_trust_proxy({"TRUST_PROXY": "10.0.0.0/8"}) == "10.0.0.0/8"
    assert resolve_trust_proxy({"TRUST_PROXY": "10.0.0.0/8, 192.168.0.0/16"}) == ["10.0.0.0/8", "192.168.0.0/16"]
    for value in ("内网", "10.0.0.0/99"):
        with pytest.raises(ValueError, match="TRUST_PROXY 配置无效"):
            resolve_trust_proxy({"TRUST_PROXY": value})


def test_production_requires_public_mail_settings():
    assert production_config(PRODUCTION) == Configuration(True, 1, "https://study.example.org")
    assert production_config({"NODE_ENV": "development"}) == Configuration(False, False, None)
    for key in ("SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASSWORD", "SMTP_FROM"):
        with pytest.raises(ValueError, match=f"缺少 {key}"):
            production_config({**PRODUCTION, key: ""})
    invalid = [
        ("SMTP_PORT", "70000", "SMTP_PORT 无效"), ("MAIL_MODE", "local", "MAIL_MODE=smtp"),
        ("SMTP_FROM", "StudySteady <local@localhost>", "开发邮箱"), ("SMTP_FROM", "robot@example.com", "开发邮箱"),
        ("APP_PUBLIC_URL", "", "APP_PUBLIC_URL"), ("APP_PUBLIC_URL", "http://study.example.org", "https"),
        ("TRUST_PROXY", "内网", "TRUST_PROXY 配置无效"),
    ]
    for key, value, reason in invalid:
        with pytest.raises(ValueError, match=reason):
            production_config({**PRODUCTION, key: value})


def test_local_mailbox_escapes_content_and_listens_on_loopback():
    mailer = create_mailer({"DEV_MAILBOX_PORT": "0"})
    try:
        mailer.send("student@example.test", "<script>x</script>", "reset-token")
        with httpx.Client(trust_env=False) as client:
            messages = client.get(mailer.url + "messages").json()
            page = client.get(mailer.url).text
        assert messages[0]["to"] == "student@example.test"
        assert messages[0]["text"] == "reset-token"
        assert "&lt;script&gt;x&lt;/script&gt;" in page
        assert "<script>x</script>" not in page
        assert httpx.URL(mailer.url).host == "127.0.0.1"
    finally:
        mailer.close()


def test_production_mailer_rejects_local_and_incomplete_settings():
    with pytest.raises(ValueError, match="生产环境"):
        create_mailer({"NODE_ENV": "production", "MAIL_MODE": "local"})
    with pytest.raises(ValueError, match="SMTP"):
        create_mailer({"NODE_ENV": "production"})


def test_smtp_uses_configured_sender_without_local_mailbox(monkeypatch):
    smtp = MagicMock()
    transport = smtp.return_value.__enter__.return_value
    monkeypatch.setattr("server.mail.smtplib.SMTP", smtp)
    mailer = create_mailer({**PRODUCTION, "SMTP_FROM": "noreply@example.test"})
    try:
        mailer.send("student@example.test", "绑定邮箱", "verify")
        transport.starttls.assert_called_once()
        transport.login.assert_called_once_with(PRODUCTION["SMTP_USER"], PRODUCTION["SMTP_PASSWORD"])
        message = transport.send_message.call_args.args[0]
        assert message["from"] == "noreply@example.test"
        assert mailer.url is None
    finally:
        mailer.close()


def test_api_routes_match_contract_and_frontend_fallback(tmp_path):
    (tmp_path / "index.html").write_text("<title>StudySteady</title>")
    (tmp_path / "sample.js").write_text("export {};")
    app = create_app(db_path=":memory:", dist_path=tmp_path, env={"DEV_MAILBOX_PORT": "0"})
    declared = [(method.upper(), path) for path, item in app.openapi()["paths"].items() for method in item]
    assert sorted(api_operations(app)) == sorted(declared)
    with TestClient(app) as client:
        assert client.get("/projects").text == "<title>StudySteady</title>"
        assert client.get("/sample.js").text == "export {};"
        assert client.get("/projects", headers={"Accept": "application/json"}).status_code == 404
        head = client.head("/api/v1/auth/session")
        assert head.status_code == 200
        assert not head.content
        missing = client.get("/api/v1/not-real", headers={"Accept": "text/html"})
        assert missing.status_code == 404
        assert missing.headers["content-type"] == "application/problem+json; charset=utf-8"
        assert missing.json()["code"] == "NOT_FOUND"


def test_legacy_time_zone_formats_keep_local_focus_date():
    assert local_date("asia/shanghai", "2026-11-19T17:30:00.000Z") == "2026-11-20"
    assert local_date("+05:30", "2026-11-19T19:00:00.000Z") == "2026-11-20"

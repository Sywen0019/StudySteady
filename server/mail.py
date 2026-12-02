import html
import json
import logging
import os
import smtplib
import ssl
from collections import deque
from email.message import EmailMessage
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Lock, Thread

from .config import SMTP_KEYS, port_number


class LocalMailbox:
    def __init__(self, port):
        self._messages = deque(maxlen=100)
        self._lock = Lock()
        mailbox = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, template, *args):
                logging.getLogger(__name__).debug(template, *args)

            def do_GET(self):
                if self.path == "/messages":
                    content = json.dumps(mailbox.messages(), ensure_ascii=False)
                    mime = "application/json"
                elif self.path == "/":
                    articles = "".join(
                        f"<article><h2>{html.escape(message['subject'])}</h2><p>收件人：{html.escape(message['to'])}</p>"
                        f"<pre>{html.escape(message['text'])}</pre></article>"
                        for message in reversed(mailbox.messages())
                    )
                    content = (
                        '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>StudySteady 本地收件箱</title>'
                        '<style>body{font:16px system-ui;max-width:800px;margin:3rem auto;padding:0 1rem}'
                        'article{border:1px solid #ddd;border-radius:10px;padding:1rem;margin:1rem 0}'
                        'pre{white-space:pre-wrap;overflow-wrap:anywhere}</style>'
                        '<h1>StudySteady 本地收件箱</h1><p>仅供本机开发使用，重启后清空。</p>'
                        + (articles or "<p>暂无邮件。</p>") + "</html>"
                    )
                    mime = "text/html"
                else:
                    self.send_response(404)
                    self.end_headers()
                    return
                body = content.encode("utf-8")
                self.send_response(200)
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.send_header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'")
                self.send_header("Content-Type", f"{mime}; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self._server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
        self.url = f"http://127.0.0.1:{self._server.server_port}/"
        self._thread = Thread(target=self._server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        self._thread.start()

    def messages(self):
        with self._lock:
            return list(self._messages)

    def send(self, to, subject, text):
        if not (to and subject and text):
            raise ValueError("邮件缺少收件人、主题或正文。")
        with self._lock:
            self._messages.append({"to": to, "subject": subject, "text": text})

    def close(self):
        self._server.shutdown()
        self._server.server_close()
        self._thread.join()


class SMTPMailer:
    url = None

    def __init__(self, env):
        if not all(env.get(key) for key in SMTP_KEYS):
            raise ValueError("SMTP 模式需要配置 SMTP_HOST、SMTP_PORT、SMTP_USER、SMTP_PASSWORD 和 SMTP_FROM。")
        self.host, self.port = env["SMTP_HOST"], port_number(env["SMTP_PORT"], "SMTP_PORT")
        self.user, self.password, self.sender = env["SMTP_USER"], env["SMTP_PASSWORD"], env["SMTP_FROM"]

    def send(self, to, subject, text):
        message = EmailMessage()
        message["From"], message["To"], message["Subject"] = self.sender, to, subject
        message.set_content(text)
        context = ssl.create_default_context()
        if self.port == 465:
            with smtplib.SMTP_SSL(self.host, self.port, timeout=15, context=context) as server:
                server.login(self.user, self.password)
                server.send_message(message)
        else:
            with smtplib.SMTP(self.host, self.port, timeout=15) as server:
                server.starttls(context=context)
                server.login(self.user, self.password)
                server.send_message(message)

    def close(self):
        pass


def create_mailer(env=None):
    env = os.environ if env is None else env
    production = env.get("NODE_ENV") == "production"
    mode = (env.get("MAIL_MODE") or ("smtp" if production else "local")).strip().lower()
    if mode == "smtp":
        return SMTPMailer(env)
    if mode != "local" or production:
        raise ValueError("生产环境必须使用 SMTP 邮件服务。")
    return LocalMailbox(port_number(env.get("DEV_MAILBOX_PORT") or "3002", "DEV_MAILBOX_PORT", allow_zero=True))

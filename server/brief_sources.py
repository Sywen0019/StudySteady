"""Public-source collection and paragraph retrieval for learning briefs."""
import hashlib
import json
import os
import re
import unicodedata
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from contextlib import nullcontext
from datetime import datetime, timezone
from html.parser import HTMLParser
from urllib.error import HTTPError

from . import deepseek

SOURCES = [
    {"id": "python", "name": "Python Blog", "url": "https://blog.python.org/feeds/posts/default", "host": "blog.python.org", "topics": ["python"]},
    {"id": "vue", "name": "Vue Blog", "url": "https://blog.vuejs.org/feed.rss", "host": "blog.vuejs.org", "topics": ["vue"]},
]
MAX_BYTES = 2_000_000


def normalize_url(url):
    parts = urllib.parse.urlsplit(url)
    if parts.scheme.lower() != "https" or parts.username or parts.password or parts.port not in (None, 443):
        raise ValueError("仅支持可信的 HTTPS 来源")
    host = (parts.hostname or "").lower()
    if host not in {source["host"] for source in SOURCES}:
        raise ValueError("来源不在白名单")
    query = urllib.parse.parse_qsl(parts.query, keep_blank_values=True)
    query = sorted((k, v) for k, v in query if not k.lower().startswith("utm_") and k.lower() not in {"fbclid", "gclid"})
    return urllib.parse.urlunsplit(("https", host, parts.path or "/", urllib.parse.urlencode(query), ""))


class SafeRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        normalize_url(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def fetch_url(url):
    url = normalize_url(url)
    request = urllib.request.Request(url, headers={"User-Agent": "StudySteady/1.0 (+public educational research)"})
    with urllib.request.build_opener(SafeRedirect()).open(request, timeout=15) as response:
        data = response.read(MAX_BYTES + 1)
        if len(data) > MAX_BYTES:
            raise ValueError("来源正文过大")
        return data


class TextExtractor(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.skip = 0
        self.depth = 0
        self.current = []
        self.paragraphs = []

    def handle_starttag(self, tag, attrs):
        if tag in {"script", "style", "nav", "footer", "header", "aside", "noscript"}:
            self.skip += 1
        elif not self.skip and tag in {"p", "h1", "h2", "h3", "li"}:
            self.depth += 1

    def handle_endtag(self, tag):
        if tag in {"script", "style", "nav", "footer", "header", "aside", "noscript"} and self.skip:
            self.skip -= 1
        elif not self.skip and tag in {"p", "h1", "h2", "h3", "li"} and self.depth:
            self.depth -= 1
            if self.depth == 0:
                text = re.sub(r"\s+", " ", "".join(self.current)).strip()
                if len(text) >= 20:
                    self.paragraphs.append(text)
                self.current = []

    def handle_data(self, data):
        if not self.skip and self.depth:
            self.current.append(data)


def paragraphs_from_html(html):
    parser = TextExtractor()
    parser.feed(html.decode("utf-8", errors="replace") if isinstance(html, bytes) else html)
    # Split very long paragraphs on sentence boundaries while preserving exact source text.
    chunks = []
    for paragraph in parser.paragraphs:
        chunks.extend(re.findall(r".{1,1800}(?:[.!?。！？](?:\s|$)|$)|.{1,1800}", paragraph))
    return [{"id": str(i), "text": text.strip()} for i, text in enumerate(chunks, 1) if text.strip()]


def digest(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _tag(element):
    return element.tag.rsplit("}", 1)[-1]


def parse_feed(raw, source):
    root = ET.fromstring(raw)
    entries = []
    for node in root.iter():
        if _tag(node) not in {"entry", "item"}:
            continue
        fields = {}
        links = []
        for child in node:
            key = _tag(child)
            if key == "link":
                value = child.attrib.get("href") or child.text
                if value and child.attrib.get("rel", "alternate") == "alternate":
                    links.append(value)
            elif key in {"title", "id", "guid", "published", "updated", "pubDate"}:
                fields[key] = "".join(child.itertext()).strip()
        if not links:
            continue
        try:
            url = normalize_url(urllib.parse.urljoin(source["url"], links[0]))
        except ValueError:
            continue
        entries.append({"url": url, "title": fields.get("title") or url, "entry_id": fields.get("id") or fields.get("guid") or url, "published_at": fields.get("published") or fields.get("pubDate") or None})
    return entries


def save_document(db, source, entry, raw):
    paragraphs = paragraphs_from_html(raw)
    if not paragraphs:
        raise ValueError("未找到正文段落")
    url = normalize_url(entry["url"])
    old = db.execute("SELECT id, version, body FROM brief_documents WHERE url=? OR (source_id=? AND source_entry_id=?)", (url, source["id"], entry.get("entry_id"))).fetchone()
    # sqlite Row and project dictionary rows are both keyed.
    document_id = old["id"] if old else digest(url)
    version = digest("\n".join(p["text"] for p in paragraphs))
    now = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    document = {"id": document_id, "version": version, "title": entry["title"], "url": url, "source_id": source["id"], "source_name": source["name"], "published_at": entry.get("published_at"), "fetched_at": now, "topics": source["topics"], "reading_minutes": max(1, (sum(len(p["text"].split()) for p in paragraphs) + 199) // 200), "paragraphs": paragraphs, "summary": {"status": "unconfigured", "error": "尚未配置模型", "text": "", "claims": [], "model": None, "generated_at": None}}
    if old and old["version"] == version:
        document["summary"] = json.loads(old["body"]).get("summary", document["summary"])
    with (db.transaction() if hasattr(db, "transaction") else nullcontext()):
        db.execute("INSERT INTO brief_documents(id, version, url, source_id, source_entry_id, body) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET version=excluded.version,url=excluded.url,source_id=excluded.source_id,source_entry_id=excluded.source_entry_id,body=excluded.body", (document_id, version, url, source["id"], entry.get("entry_id"), json.dumps(document, ensure_ascii=False)))
        db.execute("DELETE FROM brief_paragraphs WHERE document_id=?", (document_id,))
        db.executemany("INSERT INTO brief_paragraphs(document_id,version,paragraph_id,text,title) VALUES(?,?,?,?,?)", [(document_id, version, p["id"], p["text"], document["title"]) for p in paragraphs])
    return document


def refresh_sources(db, fetch=None, limit=5, *, sources=None):
    fetch = fetch or fetch_url
    documents, errors = [], []
    for source in SOURCES if sources is None else sources:
        try:
            entries = parse_feed(fetch(source["url"]), source)
        except Exception:
            errors.append({"source_id": source["id"], "error": "订阅源获取失败"})
            continue
        for entry in entries[:limit]:
            try:
                documents.append(save_document(db, source, entry, fetch(entry["url"])))
            except Exception:
                errors.append({"source_id": source["id"], "url": entry["url"], "error": "正文获取失败"})
    return {"documents": documents, "errors": errors}


def ingest_url(db, url, fetch=None, *, title=None):
    url = normalize_url(url)
    source = next(s for s in SOURCES if s["host"] == urllib.parse.urlsplit(url).hostname)
    old = db.execute("SELECT source_entry_id,body FROM brief_documents WHERE url=?", (url,)).fetchone()
    previous = json.loads(old["body"]) if old else {}
    entry = {"url": url, "title": previous.get("title") or title or url,
             "entry_id": old["source_entry_id"] if old else url, "published_at": previous.get("published_at")}
    return save_document(db, source, entry, (fetch or fetch_url)(url))


def save_summary(db, document, summary):
    db.execute("UPDATE brief_documents SET body=json_set(body, '$.summary', json(?)) WHERE id=? AND version=?",
               (json.dumps(summary, ensure_ascii=False), document["id"], document["version"]))


def catalog(db):
    return {"sources": [{k: s[k] for k in ("id", "name", "url")} for s in SOURCES], "documents": [json.loads(row["body"]) for row in db.execute("SELECT body FROM brief_documents ORDER BY id")]}


ALIASES = {"编程语言": "programming language", "编程": "programming", "语言": "language", "发布": "release", "版本": "release", "安全": "security", "性能": "performance", "特性": "features", "功能": "features", "更新": "update", "框架": "framework", "文档": "documentation", "异步": "async"}


def retrieve(db, question, limit=8):
    question = unicodedata.normalize("NFKC", question).lower()
    terms = re.findall(r"[a-z0-9_]+|[\u4e00-\u9fff]+", question)
    terms += [term for chinese, english in ALIASES.items() if chinese in question for term in english.split()]
    terms = list(dict.fromkeys(t for t in terms if len(t) > 1 and t not in {"what", "the", "what's", "this", "about"}))[:24]
    if not terms:
        return []
    query = " OR ".join('"' + t.replace('"', '""') + '"' for t in terms)
    rows = db.execute("SELECT p.document_id,p.version,p.paragraph_id,p.text,p.title,d.url FROM brief_paragraphs p JOIN brief_documents d ON d.id=p.document_id WHERE brief_paragraphs MATCH ? ORDER BY bm25(brief_paragraphs) LIMIT ?", (query, min(max(limit, 1), 30))).fetchall()
    return [dict(row) for row in rows]


class SearchUnavailable(Exception):
    pass


class SearchAdapter:
    def search(self, query):
        raise SearchUnavailable("尚未配置网页搜索供应商")


class DeepSeekSearch(SearchAdapter):
    def __init__(self, env=None, transport=None):
        env = os.environ if env is None else env
        self.key = env.get("DEEPSEEK_API_KEY", "").strip()
        self.transport = transport or deepseek.post_json

    def search(self, query):
        if not self.key:
            return super().search(query)
        if not query.strip() or len(query) > deepseek.QUERY_LIMIT:
            raise SearchUnavailable("公开检索词须为 1～128 个字符")
        try:
            response = self.transport(
                deepseek.SEARCH_URL,
                {"Authorization": f"Bearer {self.key}", "Content-Type": "application/json"},
                {"query": query, "count": 10, "need_content": False},
                timeout=12,
            )
        except HTTPError as error:
            raise SearchUnavailable(deepseek.failure_message(error.code, "网页搜索")) from None
        except OSError:
            raise SearchUnavailable("网页搜索请求失败，请稍后重试") from None
        except ValueError:
            raise SearchUnavailable("网页搜索返回无效响应") from None
        if not isinstance(response, dict) or not isinstance(response.get("results"), list):
            raise SearchUnavailable("网页搜索返回无效响应")
        return [
            {"url": item["url"], "title": item.get("title") if isinstance(item.get("title"), str) else ""}
            for item in response["results"][:10]
            if isinstance(item, dict) and isinstance(item.get("url"), str)
        ]


class FixtureSearch(SearchAdapter):
    """Explicit test/development substitute, never selected by production automatically."""
    def __init__(self, results):
        self.results = results
        self.calls = []

    def search(self, query):
        self.calls.append(query)
        return self.results

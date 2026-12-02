"""Public learning-brief API. Personal space data never enters this module."""
import asyncio
import logging
from contextlib import closing

from fastapi import APIRouter, Request
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from . import brief_model, brief_sources, deepseek
from .common import Problem
from .database import open_database
from .http import Authorized, limit_model_requests, require_model_account

router = APIRouter()
logger = logging.getLogger("uvicorn.error")


class AskRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    document_id: str = Field(min_length=1, max_length=200)
    question: str = Field(min_length=1, max_length=2000)
    allow_web: bool = False
    search_query: str = Field(default="", max_length=deepseek.QUERY_LIMIT)


def evidence_documents(db, hits):
    documents = {d["id"]: d for d in brief_sources.catalog(db)["documents"]}
    grouped = {}
    for hit in hits:
        doc = documents.get(hit["document_id"])
        if not doc or doc["version"] != hit["version"]:
            continue
        target = grouped.setdefault(doc["id"], {**doc, "paragraphs": []})
        target["paragraphs"].append({"id": hit["paragraph_id"], "text": hit["text"]})
    return list(grouped.values())


@router.get("/briefs/catalog")
async def catalog(request: Request):
    return {**brief_sources.catalog(request.app.state.db), "preparing": request.app.state.brief_preparing}


def bootstrap_catalog(path, model):
    with closing(open_database(path, existing=True)) as db:
        docs = brief_sources.catalog(db)["documents"]
        by_source = {source["id"]: [] for source in brief_sources.SOURCES}
        for doc in docs:
            if doc["source_id"] in by_source:
                by_source[doc["source_id"]].append(doc)
        missing = [source for source in brief_sources.SOURCES if not by_source[source["id"]]]
        collected = brief_sources.refresh_sources(db, limit=1, sources=missing)
        for doc in collected["documents"]:
            by_source[doc["source_id"]].append(doc)
        for group in by_source.values():
            if group and not any(doc["summary"]["status"] == "ready" for doc in group):
                newest = max(group, key=lambda doc: doc["published_at"] or doc["fetched_at"])
                summary = brief_model.summarize(newest, db=db, client=model)
                brief_sources.save_summary(db, newest, summary)
        if collected["errors"]:
            logger.warning("部分官方来源暂时无法获取，稍后可运行 brief-refresh 重试")


async def prepare_catalog(app, path):
    try:
        await asyncio.to_thread(bootstrap_catalog, path, app.state.brief_model)
    except Exception:
        logger.warning("初始化学习简报失败，可运行 brief-refresh 重试")
    finally:
        app.state.brief_preparing = False


async def collect_search_results(db, found):
    results, seen = [], set()
    for item in found[:10]:
        try:
            url = brief_sources.normalize_url(item["url"])
        except (TypeError, ValueError, KeyError):
            continue
        if url not in seen:
            seen.add(url)
            results.append({"url": url, "title": str(item.get("title") or url)[:500]})

    async def fetch(item):
        return await asyncio.to_thread(brief_sources.fetch_url, item["url"])

    # Bound the number of reads and fetch independently before updating SQLite on its owning thread.
    selected = results[:3]
    fetched = await asyncio.gather(*(fetch(item) for item in selected), return_exceptions=True)
    ingested = False
    for item, raw in zip(selected, fetched):
        if isinstance(raw, (OSError, ValueError)):
            continue
        if isinstance(raw, BaseException):
            raise raw
        try:
            brief_sources.ingest_url(db, item["url"], fetch=lambda _: raw, title=item["title"])
            ingested = True
        except ValueError:
            continue
    return results, ingested


@router.post("/briefs/ask")
async def ask(req: Authorized):
    require_model_account(req)
    try:
        body = AskRequest.model_validate(req.payload)
    except ValidationError:
        raise Problem(422, "VALIDATION_FAILED", "问答字段无效") from None
    db = req.db
    request = req.request
    if not db.one("SELECT id FROM brief_documents WHERE id=?", body.document_id):
        raise Problem(404, "NOT_FOUND", "资料不存在")
    if not body.question.strip():
        raise Problem(422, "VALIDATION_FAILED", "请输入问题")
    limit_model_requests(req)
    steps = ["local_search"]
    hits = brief_sources.retrieve(db, body.question)
    model = request.app.state.brief_model
    result = await asyncio.to_thread(brief_model.answer, body.question, evidence_documents(db, hits), client=model)
    if hits:
        steps.append("answer")
    results = []
    if result["status"] == "insufficient_evidence" and body.allow_web:
        if not body.search_query.strip():
            return {**result, "gap": "请确认公开检索词后再联网。", "steps": steps, "search_results": results}
        steps.append("web_search")
        try:
            found = await asyncio.to_thread(request.app.state.brief_search.search, body.search_query)
        except brief_sources.SearchUnavailable as error:
            result = {**result, "status": "search_failed", "gap": f"{error}。{result['gap']}"}
        else:
            results, ingested = await collect_search_results(db, found)
            if ingested:
                steps.append("local_search_after_web")
                new_hits = brief_sources.retrieve(db, f"{body.question} {body.search_query}")
                if new_hits:
                    result = await asyncio.to_thread(brief_model.answer, body.question, evidence_documents(db, new_hits), client=model)
                    steps.append("answer_after_web")
            else:
                result["gap"] += " 本轮搜索没有取得可用的官方来源正文。"
    return {**result, "steps": steps, "search_results": results}

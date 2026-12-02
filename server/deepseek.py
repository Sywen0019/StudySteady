"""Shared transport defaults for the official DeepSeek endpoints."""
import json
from urllib.request import HTTPRedirectHandler, Request, build_opener


BASE_URL = "https://api.deepseek.com"
MODEL = "deepseek-flash"
SEARCH_URL = f"{BASE_URL}/v1/tools/search"
QUERY_LIMIT = 128
MAX_RESPONSE_BYTES = 2_000_000


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        # The Authorization header must stay with its configured endpoint.
        return None


def post_json(url, headers, body, *, timeout):
    data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    request = Request(url, data=data, headers=headers, method="POST")
    with build_opener(NoRedirect()).open(request, timeout=timeout) as response:
        raw = response.read(MAX_RESPONSE_BYTES + 1)
    if len(raw) > MAX_RESPONSE_BYTES:
        raise ValueError("服务响应过大")
    return json.loads(raw)


def failure_message(status, service):
    reason = {
        401: "API Key 无效",
        402: "账号余额不足",
        403: "账号或请求未获授权",
        429: "请求过于频繁，请稍后重试",
    }.get(status)
    return f"{service}{'：' + reason if reason else '请求失败'}"

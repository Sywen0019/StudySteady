import ipaddress
import os
import re
from dataclasses import dataclass
from email.utils import parseaddr
from urllib.parse import urlsplit


BASE_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Frame-Options": "DENY",
    "Permissions-Policy": "geolocation=(), microphone=(), camera=(), payment=(), usb=()",
}
PROXY_PRESETS = {
    "loopback": ("127.0.0.0/8", "::1/128"),
    "linklocal": ("169.254.0.0/16", "fe80::/10"),
    "uniquelocal": ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7"),
}
SMTP_KEYS = ("SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASSWORD", "SMTP_FROM")


def port_number(value, name, *, allow_zero=False):
    try:
        port = int(value)
    except (TypeError, ValueError):
        port = -1
    if not int(not allow_zero) <= port <= 65535:
        raise ValueError(f"{name} 无效。")
    return port


def resolve_trust_proxy(env):
    raw = env.get("TRUST_PROXY", "").strip()
    if not raw or raw.lower() == "false" or raw == "0":
        return False
    if raw.lower() == "true":
        return True
    if re.fullmatch(r"[0-9]+", raw):
        if int(raw) > 32:
            raise ValueError(f"TRUST_PROXY 的代理层数过大：{raw}。")
        return int(raw)
    tokens = [part.strip() for part in raw.split(",") if part.strip()]
    if not tokens:
        raise ValueError("TRUST_PROXY 配置无效。")
    for token in tokens:
        if token not in PROXY_PRESETS:
            try:
                ipaddress.ip_network(token, strict=False)
            except ValueError as error:
                raise ValueError(f"TRUST_PROXY 配置无效：{token}。") from error
    return tokens[0] if len(tokens) == 1 else tokens


def proxy_networks(trust):
    if isinstance(trust, str):
        trust = [trust]
    return tuple(ipaddress.ip_network(network, strict=False) for token in trust for network in PROXY_PRESETS.get(token, (token,)))


def client_address(client, forwarded, trust):
    if not client or not forwarded or not trust:
        return client
    chain = [client] + [part.strip() for part in reversed(forwarded.split(",")) if part.strip()]
    if trust is True:
        return chain[-1]
    if isinstance(trust, int):
        return chain[min(trust, len(chain) - 1)]
    for address in chain[:-1]:
        try:
            value = ipaddress.ip_address(address)
            mapped = getattr(value, "ipv4_mapped", None)
        except ValueError:
            return address
        if not any(value in network or (mapped is not None and mapped in network) for network in trust):
            return address
    return chain[-1]


@dataclass(frozen=True)
class Configuration:
    production: bool
    trust_proxy: bool | int | str | list
    public_url: str | None


def production_config(env=None):
    env = os.environ if env is None else env
    trust = resolve_trust_proxy(env)
    if env.get("NODE_ENV") != "production":
        return Configuration(False, trust, None)
    if (env.get("MAIL_MODE") or "smtp").strip().lower() != "smtp":
        raise ValueError("生产环境必须配置 MAIL_MODE=smtp，本地收件箱只用于开发。")
    for name in SMTP_KEYS:
        if not env.get(name, "").strip():
            raise ValueError(f"生产环境缺少 {name} 配置。")
    port_number(env["SMTP_PORT"], "生产环境 SMTP_PORT")
    address = parseaddr(env["SMTP_FROM"])[1].lower()
    local, _, domain = address.partition("@")
    if not local or not domain or "@" in domain:
        raise ValueError("生产环境 SMTP_FROM 不是有效邮箱。")
    dev_domains = {"localhost", "localhost.localdomain", "example.com", "example.org", "example.net", "test", "invalid", "local"}
    if domain in dev_domains or domain.endswith((".local", ".localhost", ".test", ".invalid", ".example", ".internal")):
        raise ValueError("生产环境 SMTP_FROM 不能使用开发邮箱。")
    if "." not in domain:
        raise ValueError("生产环境 SMTP_FROM 必须使用真实域名。")
    url = env.get("APP_PUBLIC_URL", "").strip()
    if not url:
        raise ValueError("生产环境缺少 APP_PUBLIC_URL。")
    parsed = urlsplit(url)
    if parsed.scheme != "https" or not parsed.hostname:
        raise ValueError("生产环境 APP_PUBLIC_URL 必须使用 https 地址。")
    return Configuration(True, trust, url.rstrip("/"))

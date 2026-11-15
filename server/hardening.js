/**
 * 安全响应头、反向代理信任与生产配置校验（WP5）。
 *
 * 纯函数 / 纯中间件，不依赖 server/app.js，便于单测；由 lead 在挂载点接入：
 *   app.set("trust proxy", resolveTrustProxy(process.env));
 *   app.use(securityHeaders());
 *   assertProductionConfig(process.env);   // 非生产环境是空操作，可无条件调用
 *
 * 说明：
 * - 响应头只加本文件列出的几项，不注入 CSP，避免破坏 Vue 应用的运行时样式；
 * - HSTS 只在生产环境下发，本地 http 调试不会被浏览器强制升级；
 * - TRUST_PROXY 用 Express 认可的形式：false / true / 层数 / 预设名 / IP / CIDR，
 *   逗号分隔多个时返回数组；写错在启动阶段直接报错，而不是等到限流按错 IP 计数。
 */
import { isIP } from "node:net";

const BASE_HEADERS = Object.freeze({
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "geolocation=(), microphone=(), camera=(), payment=(), usb=()",
});

const HSTS = "max-age=31536000; includeSubDomains";
const TRUST_PROXY_PRESETS = new Set(["loopback", "linklocal", "uniquelocal"]);
const DEV_MAIL_DOMAINS = new Set(["localhost", "localhost.localdomain", "example.com", "example.org", "example.net", "test", "invalid", "local"]);
const DEV_MAIL_SUFFIXES = [".local", ".localhost", ".test", ".invalid", ".example", ".internal"];

/** 安全响应头中间件；生产环境额外下发 Strict-Transport-Security。 */
export function securityHeaders(environment = process.env) {
  const production = environment.NODE_ENV === "production";
  const headers = production ? { ...BASE_HEADERS, "Strict-Transport-Security": HSTS } : { ...BASE_HEADERS };
  return (req, res, next) => {
    for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
    next();
  };
}

function isProxyAddress(token) {
  if (TRUST_PROXY_PRESETS.has(token) || isIP(token)) return true;
  const [address, bits, ...extra] = token.split("/");
  if (extra.length || !/^\d+$/.test(bits ?? "")) return false;
  const family = isIP(address);
  if (!family) return false;
  return Number(bits) <= (family === 6 ? 128 : 32);
}

/**
 * 把 TRUST_PROXY 解析成 app.set("trust proxy", ...) 可用的值。
 * 未配置或 0/false 表示不信任任何代理（本地直连的默认值）。
 */
export function resolveTrustProxy(environment = process.env) {
  const raw = String(environment.TRUST_PROXY ?? "").trim();
  if (!raw || raw.toLowerCase() === "false" || raw === "0") return false;
  if (raw.toLowerCase() === "true") return true;
  if (/^\d+$/.test(raw)) {
    if (Number(raw) > 32) throw new Error(`TRUST_PROXY 的代理层数过大：${raw}。`);
    return Number(raw);
  }
  const tokens = raw.split(",").map((value) => value.trim()).filter(Boolean);
  for (const token of tokens) if (!isProxyAddress(token)) throw new Error(`TRUST_PROXY 配置无效：${token}。`);
  return tokens.length === 1 ? tokens[0] : tokens;
}

function assertPublicMailbox(from) {
  const angle = String(from).match(/<([^>]*)>/);
  const address = String(angle ? angle[1] : from).trim().toLowerCase();
  const [localPart, domain, ...rest] = address.split("@");
  if (!localPart || !domain || rest.length) throw new Error(`生产环境 SMTP_FROM 不是有效邮箱：${from}。`);
  if (DEV_MAIL_DOMAINS.has(domain) || DEV_MAIL_SUFFIXES.some((suffix) => domain.endsWith(suffix))) {
    throw new Error(`生产环境 SMTP_FROM 不能使用开发邮箱：${address}。`);
  }
  if (!domain.includes(".")) throw new Error(`生产环境 SMTP_FROM 必须使用真实域名，当前为 ${domain}。`);
}

/**
 * 生产配置校验：缺 SMTP 参数或仍在用开发邮箱时直接抛错，让服务启动即失败，
 * 而不是等用户点“找回密码”才发现邮件发不出去。
 * 非生产环境只校验 TRUST_PROXY 语法，返回 production:false。
 */
export function assertProductionConfig(environment = process.env) {
  const trustProxy = resolveTrustProxy(environment);
  if (environment.NODE_ENV !== "production") return { production: false, trustProxy, publicUrl: null };

  const mode = String(environment.MAIL_MODE || "smtp").trim().toLowerCase();
  if (mode !== "smtp") throw new Error("生产环境必须配置 MAIL_MODE=smtp，本地收件箱只用于开发。");
  for (const name of ["SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASSWORD", "SMTP_FROM"]) {
    if (!String(environment[name] ?? "").trim()) throw new Error(`生产环境缺少 ${name} 配置。`);
  }
  const port = Number(environment.SMTP_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("生产环境 SMTP_PORT 无效。");
  assertPublicMailbox(environment.SMTP_FROM);

  const publicUrl = String(environment.APP_PUBLIC_URL ?? "").trim();
  if (!publicUrl) throw new Error("生产环境缺少 APP_PUBLIC_URL（邮件里的验证与重设链接需要绝对地址）。");
  if (!/^https:\/\//i.test(publicUrl)) throw new Error("生产环境 APP_PUBLIC_URL 必须使用 https 地址。");

  return { production: true, trustProxy, publicUrl: publicUrl.replace(/\/+$/, "") };
}

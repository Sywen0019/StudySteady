import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { assertProductionConfig, resolveTrustProxy, securityHeaders } from "../server/hardening.js";
import { listenForHttp } from "./listen.mjs";

async function withServer(environment, inspect) {
  const app = express();
  app.use(securityHeaders(environment));
  app.get("/", (req, res) => res.json({ data: [] }));
  const server = await listenForHttp(app);
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/`);
    inspect(response);
  } finally {
    await new Promise((done) => server.close(done));
  }
}

test("安全响应头在开发环境生效且不下发 HSTS", async () => {
  await withServer({ NODE_ENV: "development" }, (response) => {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
    assert.equal(response.headers.get("x-frame-options"), "DENY");
    assert.match(response.headers.get("permissions-policy"), /geolocation=\(\)/);
    assert.equal(response.headers.get("strict-transport-security"), null);
  });
});

test("生产环境额外下发 HSTS", async () => {
  await withServer({ NODE_ENV: "production" }, (response) => {
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.match(response.headers.get("strict-transport-security"), /^max-age=\d+/);
  });
  // 不传参数时读取 process.env；测试进程不是生产环境，因此没有 HSTS。
  assert.equal(process.env.NODE_ENV, undefined);
  const app = express();
  app.use(securityHeaders());
  app.get("/", (req, res) => res.end());
  const server = await listenForHttp(app);
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/`);
    assert.equal(response.headers.get("strict-transport-security"), null);
    assert.equal(response.headers.get("x-frame-options"), "DENY");
  } finally {
    await new Promise((done) => server.close(done));
  }
});

test("TRUST_PROXY 解析为 Express 认可的取值", () => {
  assert.equal(resolveTrustProxy({}), false);
  assert.equal(resolveTrustProxy({ TRUST_PROXY: "" }), false);
  assert.equal(resolveTrustProxy({ TRUST_PROXY: "false" }), false);
  assert.equal(resolveTrustProxy({ TRUST_PROXY: "0" }), false);
  assert.equal(resolveTrustProxy({ TRUST_PROXY: "true" }), true);
  assert.equal(resolveTrustProxy({ TRUST_PROXY: "1" }), 1);
  assert.equal(resolveTrustProxy({ TRUST_PROXY: "loopback" }), "loopback");
  assert.equal(resolveTrustProxy({ TRUST_PROXY: "10.0.0.0/8" }), "10.0.0.0/8");
  assert.deepEqual(resolveTrustProxy({ TRUST_PROXY: "10.0.0.0/8, 192.168.0.0/16" }), ["10.0.0.0/8", "192.168.0.0/16"]);
  assert.throws(() => resolveTrustProxy({ TRUST_PROXY: "内网" }), /TRUST_PROXY 配置无效/);
  assert.throws(() => resolveTrustProxy({ TRUST_PROXY: "10.0.0.0/99" }), /TRUST_PROXY 配置无效/);
});

test("生产配置缺少 SMTP 或使用开发邮箱时启动即失败", () => {
  const production = {
    NODE_ENV: "production",
    MAIL_MODE: "smtp",
    SMTP_HOST: "smtp.mailprovider.cn",
    SMTP_PORT: "587",
    SMTP_USER: "robot",
    SMTP_PASSWORD: "smtp-password",
    SMTP_FROM: "StudySteady <robot@mail.studysteady.cn>",
    APP_PUBLIC_URL: "https://study.example.org/",
    TRUST_PROXY: "1",
  };
  assert.deepEqual(assertProductionConfig(production), { production: true, trustProxy: 1, publicUrl: "https://study.example.org" });
  assert.deepEqual(assertProductionConfig({ NODE_ENV: "development" }), { production: false, trustProxy: false, publicUrl: null });

  for (const name of ["SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASSWORD", "SMTP_FROM"]) {
    assert.throws(() => assertProductionConfig({ ...production, [name]: "" }), new RegExp(`缺少 ${name}`));
  }
  assert.throws(() => assertProductionConfig({ ...production, SMTP_PORT: "70000" }), /SMTP_PORT 无效/);
  assert.throws(() => assertProductionConfig({ ...production, MAIL_MODE: "local" }), /MAIL_MODE=smtp/);
  assert.throws(() => assertProductionConfig({ ...production, SMTP_FROM: "StudySteady <local@localhost>" }), /开发邮箱/);
  assert.throws(() => assertProductionConfig({ ...production, SMTP_FROM: "robot@example.com" }), /开发邮箱/);
  assert.throws(() => assertProductionConfig({ ...production, APP_PUBLIC_URL: "" }), /APP_PUBLIC_URL/);
  assert.throws(() => assertProductionConfig({ ...production, APP_PUBLIC_URL: "http://study.example.org" }), /https/);
  assert.throws(() => assertProductionConfig({ ...production, TRUST_PROXY: "内网" }), /TRUST_PROXY 配置无效/);
});

import test from "node:test";
import assert from "node:assert/strict";
import worker from "../public/_worker.js";
import { createApp } from "../server/app.js";
import { listenForHttp } from "./listen.mjs";

const site = "https://studysteady.pages.dev";
const env = { BACKEND_ORIGIN: "https://backend.trycloudflare.com" };

test("Pages 网关通过真实 Express 完成登录授权、幂等写入和版本冲突", async (t) => {
  const backend = createApp({ dbPath: ":memory:" });
  const server = await listenForHttp(backend.app);
  const nativeFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input, options) => {
    const target = new URL(input);
    assert.equal(target.origin, env.BACKEND_ORIGIN);
    const headers = new Headers(options.headers);
    if (headers.has("Origin")) {
      assert.equal(headers.get("Origin"), target.origin);
      // Node fetch 按连接地址生成 Host，在本地连接中模拟相同的来源约束。
      headers.set("Origin", `http://127.0.0.1:${server.address().port}`);
    }
    return nativeFetch(`http://127.0.0.1:${server.address().port}${target.pathname}${target.search}`, { ...options, headers });
  });
  async function call(path, { method = "GET", headers = {}, body } = {}) {
    const response = await worker.fetch(new Request(`${site}/api/v1${path}`, {
      method,
      headers: { Origin: site, ...headers, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    }), env);
    return { response, body: await response.json() };
  }
  try {
    const registered = await call("/auth/register", {
      method: "POST", body: { username: "pages_student", password: "safe-password-123" },
    });
    assert.equal(registered.response.status, 201, JSON.stringify(registered.body));
    const setCookie = registered.response.headers.get("set-cookie");
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Lax/i);
    const cookie = setCookie.split(";")[0];
    const headers = { Cookie: cookie, "X-Account-Id": registered.body.data.account.id };
    const session = await call("/auth/session", { headers });
    assert.equal(session.body.data[0].account.id, registered.body.data.account.id);
    const snapshot = await call("/sync/snapshot", { headers });
    headers["X-Data-Epoch"] = snapshot.body.meta.dataEpoch;
    const options = {
      method: "POST", headers: { ...headers, "Idempotency-Key": "pages-create-task" },
      body: { id: "pages-task", title: "代理任务", priority: "medium", status: "todo", estimatedMinutes: 30 },
    };
    const created = await call("/tasks", options);
    assert.equal(created.response.status, 201, JSON.stringify(created.body));
    const retried = await call("/tasks", options);
    assert.deepEqual(retried.body, created.body);
    assert.equal(retried.response.headers.get("etag"), created.response.headers.get("etag"));
    const changed = await call("/tasks/pages-task", {
      method: "PATCH", headers: { ...headers, "Idempotency-Key": "pages-change-task", "If-Match": created.response.headers.get("etag") },
      body: { changes: { title: "已修改" } },
    });
    assert.equal(changed.response.status, 200, JSON.stringify(changed.body));
    const stale = await call("/tasks/pages-task", {
      method: "PATCH", headers: { ...headers, "Idempotency-Key": "pages-stale-task", "If-Match": created.response.headers.get("etag") },
      body: { changes: { title: "旧版本" } },
    });
    assert.equal(stale.response.status, 412);
    assert.equal(stale.response.headers.get("content-type"), "application/problem+json; charset=utf-8");
    assert.equal(stale.response.headers.get("cache-control"), "no-store");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    backend.close();
  }
});

test("Pages 网关拒绝外站来源、空来源和错误配置", async (t) => {
  const upstream = t.mock.method(globalThis, "fetch", () => { throw new Error("不应访问上游"); });
  for (const origin of ["https://other.example", "null"]) {
    const response = await worker.fetch(new Request(`${site}/api/v1/auth/login`, { method: "POST", headers: { Origin: origin } }), env);
    assert.equal(response.status, 403);
  }
  for (const address of [undefined, "http://localhost:3001", `${site}`, "https://backend.example/api", "https://user:password@backend.example"]) {
    const response = await worker.fetch(new Request(`${site}/api/v1/auth/session`), { BACKEND_ORIGIN: address });
    assert.equal(response.status, 503);
  }
  assert.equal(upstream.mock.callCount(), 0);
});

test("Pages 网关断线返回 502，页面请求继续由静态资源服务处理", async (t) => {
  t.mock.method(globalThis, "fetch", () => { throw new Error("Tunnel stopped"); });
  const response = await worker.fetch(new Request(`${site}/api/v1/auth/session`), env);
  assert.equal(response.status, 502);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const page = await worker.fetch(new Request(`${site}/projects`), {
    ASSETS: { fetch: () => new Response("页面") },
  });
  assert.equal(await page.text(), "页面");
});

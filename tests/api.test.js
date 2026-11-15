import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../server/app.js";
import { listenForHttp } from "./listen.mjs";

test("account data stays isolated and retrying a task creation is idempotent", async () => {
  const backend = createApp({ dbPath: ":memory:" });
  const server = await listenForHttp(backend.app);
  const root = `http://127.0.0.1:${server.address().port}/api/v1`;
  async function request(path, { method = "GET", cookie, headers = {}, body } = {}) {
    const response = await fetch(root + path, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { "Content-Type": "application/json" } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { response, body: response.status === 204 ? null : await response.json() };
  }
  try {
    const a = await request("/auth/register", { method: "POST", body: { username: "sister_a", password: "safe-password-123" } });
    assert.equal(a.response.status, 201);
    const cookieA = a.response.headers.get("set-cookie").split(";")[0];
    const idA = a.body.data.account.id;
    const b = await request("/auth/register", { method: "POST", body: { username: "sister_b", password: "safe-password-456" } });
    assert.equal(b.response.status, 201);
    const cookieB = b.response.headers.get("set-cookie").split(";")[0];
    const idB = b.body.data.account.id;
    const snapshot = await request("/sync/snapshot", { cookie: cookieA, headers: { "X-Account-Id": idA } });
    assert.equal(snapshot.response.status, 200);
    const options = { method: "POST", cookie: cookieA, headers: { "X-Account-Id": idA, "X-Data-Epoch": snapshot.body.meta.dataEpoch, "Idempotency-Key": "test-operation" }, body: { id: "task-1", title: "只属于姐姐", priority: "medium", status: "todo", estimatedMinutes: 30 } };
    const first = await request("/tasks", options);
    assert.equal(first.response.status, 201, JSON.stringify(first.body));
    const again = await request("/tasks", options);
    assert.equal(again.response.status, 201);
    const list = await request("/tasks", { cookie: cookieA, headers: { "X-Account-Id": idA } });
    assert.equal(list.body.data.length, 1);
    const forbidden = await request("/tasks", { cookie: cookieB, headers: { "X-Account-Id": idA } });
    assert.equal(forbidden.response.status, 403);
    const own = await request("/tasks", { cookie: cookieB, headers: { "X-Account-Id": idB } });
    assert.deepEqual(own.body.data, []);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    backend.close();
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../server/app.js";
import { listenForHttp } from "./listen.mjs";

const PASSWORD = "long-password-1";

async function environment() {
  const instance = createApp({ dbPath: ":memory:" });
  const server = await listenForHttp(instance.app);
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  async function request(path, { method = "GET", body, headers = {}, cookie } = {}) {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    return {
      status: response.status,
      body: text ? JSON.parse(text) : null,
      contentType: response.headers.get("content-type") || "",
      cookie: response.headers.get("set-cookie")?.split(";")[0],
    };
  }
  return {
    request,
    db: instance.db,
    runMaintenance: instance.runMaintenance,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      instance.close();
    },
  };
}

async function setup(e, username) {
  const registered = await e.request("/auth/register", { method: "POST", body: { username, password: PASSWORD } });
  assert.equal(registered.status, 201);
  const account = registered.body.data.account.id;
  const accountHeader = { "X-Account-Id": account };
  const snapshot = await e.request("/sync/snapshot", { cookie: registered.cookie, headers: accountHeader });
  assert.equal(snapshot.status, 200);
  return { cookie: registered.cookie, account, accountHeader, base: { ...accountHeader, "X-Data-Epoch": snapshot.body.meta.dataEpoch }, snapshot };
}

test("分页期间持续写入的变更最终全部可见且不重复", async () => {
  const e = await environment();
  try {
    const s = await setup(e, "cursor_pagination");
    const post = (key, id) => e.request("/projects", { method: "POST", cookie: s.cookie, headers: { ...s.base, "Idempotency-Key": key }, body: { id, name: `项目 ${id}`, color: "#123456" } });
    const startCursor = s.snapshot.body.meta.cursor;
    for (let index = 0; index < 5; index += 1) assert.equal((await post(`page-${index}`, `p${index}`)).status, 201);

    const first = await e.request(`/sync/changes?cursor=${encodeURIComponent(startCursor)}&limit=2`, { cookie: s.cookie, headers: s.accountHeader });
    assert.equal(first.status, 200);
    assert.equal(first.body.data.length, 2);
    assert.equal(first.body.meta.hasMore, true);
    assert.equal(first.body.meta.dataEpoch, s.snapshot.body.meta.dataEpoch);
    const seen = [...first.body.data];

    for (let index = 5; index < 7; index += 1) assert.equal((await post(`page-${index}`, `p${index}`)).status, 201);

    let cursor = first.body.meta.nextCursor;
    let lastCursor = null;
    while (cursor) {
      const page = await e.request(`/sync/changes?cursor=${encodeURIComponent(cursor)}&limit=2`, { cookie: s.cookie, headers: s.accountHeader });
      assert.equal(page.status, 200, JSON.stringify(page.body));
      seen.push(...page.body.data);
      lastCursor = page.body.meta.nextCursor;
      assert.ok(lastCursor, "每页都应返回下一个游标");
      cursor = page.body.meta.hasMore ? page.body.meta.nextCursor : null;
    }

    assert.deepEqual(seen.map((change) => change.id), ["p0", "p1", "p2", "p3", "p4", "p5", "p6"]);
    assert.ok(seen.every((change) => change.entity === "projects" && change.action === "upsert" && change.revision === 1 && change.dataEpoch === s.snapshot.body.meta.dataEpoch));

    const tail = await e.request(`/sync/changes?cursor=${encodeURIComponent(lastCursor)}`, { cookie: s.cookie, headers: s.accountHeader });
    assert.equal(tail.status, 200);
    assert.deepEqual(tail.body.data, []);
    assert.equal(tail.body.meta.hasMore, false);

    const finalSnapshot = await e.request("/sync/snapshot", { cookie: s.cookie, headers: s.accountHeader });
    assert.equal(finalSnapshot.body.data.projects.length, 7);
    assert.notEqual(finalSnapshot.body.meta.cursor, startCursor);
  } finally {
    await e.close();
  }
});

test("无效或越界游标返回 400 且不改变账号数据", async () => {
  const e = await environment();
  try {
    const s = await setup(e, "cursor_invalid");
    const post = (key, id) => e.request("/projects", { method: "POST", cookie: s.cookie, headers: { ...s.base, "Idempotency-Key": key }, body: { id, name: `项目 ${id}`, color: "#123456" } });
    for (const id of ["p1", "p2"]) assert.equal((await post(id, id)).status, 201);
    const before = await e.request("/sync/snapshot", { cookie: s.cookie, headers: s.accountHeader });

    const other = await setup(e, "cursor_invalid_other");
    const invalidCursors = [
      `${before.body.meta.cursor}x`,
      "not-a-cursor",
      "eyJzcGFjZUlkIjoieCJ9.invalid",
      "0.invalid-signature",
    ];
    for (const cursor of invalidCursors) {
      const rejected = await e.request(`/sync/changes?cursor=${encodeURIComponent(cursor)}`, { cookie: s.cookie, headers: s.accountHeader });
      assert.equal(rejected.status, 400, `游标 ${JSON.stringify(cursor)} 应被拒绝`);
      assert.equal(rejected.body.code, "INVALID_CURSOR");
      assert.match(rejected.contentType, /application\/problem\+json/);
    }

    // 省略或留空游标表示从最早一条变更开始，这是文档化的默认值而不是错误。
    const fromStart = await e.request("/sync/changes", { cookie: s.cookie, headers: s.accountHeader });
    assert.equal(fromStart.status, 200);
    assert.equal(fromStart.body.data.length, 2);

    const foreign = await e.request(`/sync/changes?cursor=${encodeURIComponent(other.snapshot.body.meta.cursor)}`, { cookie: s.cookie, headers: s.accountHeader });
    assert.equal(foreign.status, 400);
    assert.equal(foreign.body.code, "INVALID_CURSOR");

    const syncCursorOnList = await e.request(`/projects?cursor=${encodeURIComponent(before.body.meta.cursor)}`, { cookie: s.cookie, headers: s.accountHeader });
    assert.equal(syncCursorOnList.status, 400);
    const listPage = await e.request("/projects?limit=1", { cookie: s.cookie, headers: s.accountHeader });
    assert.equal(listPage.status, 200);
    assert.ok(listPage.body.meta.nextCursor);
    const listCursorOnSync = await e.request(`/sync/changes?cursor=${encodeURIComponent(listPage.body.meta.nextCursor)}`, { cookie: s.cookie, headers: s.accountHeader });
    assert.equal(listCursorOnSync.status, 400);
    const listCursorOnOtherEntity = await e.request(`/focus-sessions?cursor=${encodeURIComponent(listPage.body.meta.nextCursor)}`, { cookie: s.cookie, headers: s.accountHeader });
    assert.equal(listCursorOnOtherEntity.status, 400);

    const after = await e.request("/sync/snapshot", { cookie: s.cookie, headers: s.accountHeader });
    assert.deepEqual(after.body.data, before.body.data, "无效游标不应改变账号数据");
    assert.equal(after.body.meta.dataRevision, before.body.meta.dataRevision);
    assert.equal(after.body.meta.cursor, before.body.meta.cursor);

    const changes = await e.request(`/sync/changes?cursor=${encodeURIComponent(before.body.meta.cursor)}`, { cookie: s.cookie, headers: s.accountHeader });
    assert.equal(changes.status, 200);
    assert.deepEqual(changes.body.data, [], "快照之后的游标不应重复返回已覆盖的变更");
  } finally {
    await e.close();
  }
});

test("过期游标返回 410，重新获取快照后数据与写入仍完整", async () => {
  const e = await environment();
  try {
    const s = await setup(e, "cursor_expired");
    const post = (key, id) => e.request("/projects", { method: "POST", cookie: s.cookie, headers: { ...s.base, "Idempotency-Key": key }, body: { id, name: `项目 ${id}`, color: "#123456" } });
    const cursor0 = s.snapshot.body.meta.cursor;
    const revision0 = s.snapshot.body.meta.dataRevision;
    for (const id of ["p1", "p2", "p3"]) assert.equal((await post(`create-${id}`, id)).status, 201);
    const beforeExpiry = await e.request("/sync/snapshot", { cookie: s.cookie, headers: s.accountHeader });

    e.db.prepare("UPDATE events SET created_at=?").run("2000-01-01T00:00:00.000Z");
    e.runMaintenance();

    const expired = await e.request(`/sync/changes?cursor=${encodeURIComponent(cursor0)}`, { cookie: s.cookie, headers: s.accountHeader });
    assert.equal(expired.status, 410);
    assert.equal(expired.body.code, "SYNC_CURSOR_EXPIRED");
    assert.match(expired.contentType, /application\/problem\+json/);

    const fresh = await e.request("/sync/snapshot", { cookie: s.cookie, headers: s.accountHeader });
    assert.equal(fresh.status, 200);
    assert.equal(fresh.body.data.projects.length, 3);
    assert.ok(fresh.body.data.settings);
    assert.equal(fresh.body.meta.dataRevision, revision0 + 3);
    assert.ok(fresh.body.meta.cursor);
    const freshCursor = fresh.body.meta.cursor;
    const settled = await e.request(`/sync/changes?cursor=${encodeURIComponent(freshCursor)}`, { cookie: s.cookie, headers: s.accountHeader });
    assert.equal(settled.status, 200);
    assert.deepEqual(settled.body.data, []);
    assert.equal(settled.body.meta.hasMore, false);

    assert.equal((await post("after-expiry", "p4")).status, 201);
    const resumed = await e.request(`/sync/changes?cursor=${encodeURIComponent(freshCursor)}`, { cookie: s.cookie, headers: s.accountHeader });
    assert.equal(resumed.status, 200);
    assert.deepEqual(resumed.body.data.map((change) => change.id), ["p4"]);

    const finalSnapshot = await e.request("/sync/snapshot", { cookie: s.cookie, headers: s.accountHeader });
    assert.equal(finalSnapshot.body.data.projects.length, 4);
    assert.deepEqual(finalSnapshot.body.data.projects.map((project) => project.id).sort(), ["p1", "p2", "p3", "p4"]);
    assert.equal(finalSnapshot.body.meta.dataRevision, beforeExpiry.body.meta.dataRevision + 1);
  } finally {
    await e.close();
  }
});

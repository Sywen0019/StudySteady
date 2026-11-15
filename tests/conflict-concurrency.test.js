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
    return { status: response.status, body: text ? JSON.parse(text) : null, etag: response.headers.get("etag"), cookie: response.headers.get("set-cookie")?.split(";")[0] };
  }
  return {
    request,
    db: instance.db,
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
  return { cookie: registered.cookie, account, accountHeader, base: { ...accountHeader, "X-Data-Epoch": snapshot.body.meta.dataEpoch } };
}

const eventCount = (e, account) => e.db.prepare("SELECT COUNT(*) AS count FROM events WHERE space_id=?").get(account).count;

test("目标对象版本过期时冲突解决返回 409 且不产生部分写入", async () => {
  const e = await environment();
  try {
    const s = await setup(e, "conflict_resource");
    const post = (path, key, body) => e.request(path, { method: "POST", cookie: s.cookie, headers: { ...s.base, "Idempotency-Key": key }, body });
    const project = await post("/projects", "create", { id: "p", name: "初始名称", color: "#123456" });
    assert.equal(project.status, 201);
    const cloud1 = await e.request("/projects/p", { method: "PATCH", cookie: s.cookie, headers: { ...s.base, "Idempotency-Key": "cloud-1", "If-Match": project.etag }, body: { changes: { name: "云端一" } } });
    assert.equal(cloud1.status, 200);
    assert.equal(cloud1.body.data.revision, 2);

    const conflict = await post("/sync/conflicts", "candidate", { entity: "projects", entityId: "p", candidate: { ...project.body.data, name: "离线版本" }, clientModifiedAt: "2026-11-14T00:00:00Z" });
    assert.equal(conflict.status, 201);
    const conflictId = conflict.body.data.id;
    const detail = await e.request(`/sync/conflicts/${conflictId}`, { cookie: s.cookie, headers: s.accountHeader });
    const offline = detail.body.data.candidates.find((candidate) => candidate.id !== "server");
    assert.ok(offline, "冲突应包含离线候选");

    const events = eventCount(e, s.account);
    const dataRevision = (await e.request("/sync/snapshot", { cookie: s.cookie, headers: s.accountHeader })).body.meta.dataRevision;
    const resolve = (key, body) => post(`/sync/conflicts/${conflictId}/resolve`, key, body);

    const stale = await resolve("resolve-stale", { selectedCandidateId: offline.id, baseResourceRevision: 1, baseConflictRevision: detail.body.data.revision });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, "CONFLICT_STATE_CHANGED");
    const projectAfterStale = await e.request("/projects/p", { cookie: s.cookie, headers: s.accountHeader });
    assert.equal(projectAfterStale.body.data.name, "云端一");
    assert.equal(projectAfterStale.body.data.revision, 2);
    const detailAfterStale = await e.request(`/sync/conflicts/${conflictId}`, { cookie: s.cookie, headers: s.accountHeader });
    assert.equal(detailAfterStale.body.data.state, "open");
    assert.equal(detailAfterStale.body.data.revision, detail.body.data.revision);
    assert.equal(detailAfterStale.body.data.candidates.length, 2);
    assert.equal(eventCount(e, s.account), events);
    assert.equal((await e.request("/sync/snapshot", { cookie: s.cookie, headers: s.accountHeader })).body.meta.dataRevision, dataRevision);

    const cloud2 = await e.request("/projects/p", { method: "PATCH", cookie: s.cookie, headers: { ...s.base, "Idempotency-Key": "cloud-2", "If-Match": cloud1.etag }, body: { changes: { name: "云端二" } } });
    assert.equal(cloud2.status, 200);
    assert.equal(cloud2.body.data.revision, 3);
    const stillStale = await resolve("resolve-still-stale", { selectedCandidateId: offline.id, baseResourceRevision: cloud1.body.data.revision, baseConflictRevision: detail.body.data.revision });
    assert.equal(stillStale.status, 409);
    assert.equal((await e.request("/projects/p", { cookie: s.cookie, headers: s.accountHeader })).body.data.name, "云端二");
    assert.equal((await e.request(`/sync/conflicts/${conflictId}`, { cookie: s.cookie, headers: s.accountHeader })).body.data.state, "open");

    const resolved = await resolve("resolve-ok", { selectedCandidateId: offline.id, baseResourceRevision: cloud2.body.data.revision, baseConflictRevision: detail.body.data.revision });
    assert.equal(resolved.status, 200);
    assert.equal(resolved.body.data.name, "离线版本");
    const finalSnapshot = await e.request("/sync/snapshot", { cookie: s.cookie, headers: s.accountHeader });
    assert.equal(finalSnapshot.body.data.projects.length, 1);
    assert.equal(finalSnapshot.body.data.projects[0].name, "离线版本");
  } finally {
    await e.close();
  }
});

test("新候选使冲突版本过期时拒绝旧选择并保留全部候选", async () => {
  const e = await environment();
  try {
    const s = await setup(e, "conflict_revision");
    const post = (path, key, body) => e.request(path, { method: "POST", cookie: s.cookie, headers: { ...s.base, "Idempotency-Key": key }, body });
    const project = await post("/projects", "create", { id: "p", name: "初始名称", color: "#123456" });
    const cloud = await e.request("/projects/p", { method: "PATCH", cookie: s.cookie, headers: { ...s.base, "Idempotency-Key": "cloud", "If-Match": project.etag }, body: { changes: { name: "云端" } } });
    assert.equal(cloud.status, 200);

    const first = await post("/sync/conflicts", "candidate-1", { entity: "projects", entityId: "p", candidate: { ...project.body.data, name: "候选一" }, clientModifiedAt: "2026-11-14T00:00:01Z" });
    assert.equal(first.status, 201);
    assert.equal(first.body.data.revision, 1);
    const second = await post("/sync/conflicts", "candidate-2", { entity: "projects", entityId: "p", candidate: { ...project.body.data, name: "候选二" }, clientModifiedAt: "2026-11-14T00:00:02Z" });
    assert.equal(second.status, 201);
    assert.equal(second.body.data.revision, 2);
    assert.equal(second.body.data.id, first.body.data.id);

    const conflictId = second.body.data.id;
    const detail = await e.request(`/sync/conflicts/${conflictId}`, { cookie: s.cookie, headers: s.accountHeader });
    assert.equal(detail.body.data.revision, 2);
    assert.equal(detail.body.data.candidates.length, 3);
    const candidateTwo = detail.body.data.candidates.find((candidate) => candidate.data?.name === "候选二");
    assert.ok(candidateTwo, "第二个候选应保留在候选集合中");

    const events = eventCount(e, s.account);
    const resolve = (key, body) => post(`/sync/conflicts/${conflictId}/resolve`, key, body);
    const stale = await resolve("resolve-old-revision", { selectedCandidateId: candidateTwo.id, baseResourceRevision: cloud.body.data.revision, baseConflictRevision: 1 });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, "CONFLICT_STATE_CHANGED");
    assert.equal((await e.request("/projects/p", { cookie: s.cookie, headers: s.accountHeader })).body.data.name, "云端");
    const afterStale = await e.request(`/sync/conflicts/${conflictId}`, { cookie: s.cookie, headers: s.accountHeader });
    assert.equal(afterStale.body.data.state, "open");
    assert.equal(afterStale.body.data.revision, 2);
    assert.equal(afterStale.body.data.candidates.length, 3);
    assert.equal(afterStale.body.data.resolvedAt, null);
    assert.equal(eventCount(e, s.account), events);

    const resolved = await resolve("resolve-current", { selectedCandidateId: candidateTwo.id, baseResourceRevision: cloud.body.data.revision, baseConflictRevision: 2 });
    assert.equal(resolved.status, 200);
    assert.equal(resolved.body.data.name, "候选二");
    const afterResolve = await e.request(`/sync/conflicts/${conflictId}`, { cookie: s.cookie, headers: s.accountHeader });
    assert.equal(afterResolve.body.data.state, "resolved");
    assert.equal(afterResolve.body.data.revision, 3);
    assert.equal((await e.request("/projects/p", { cookie: s.cookie, headers: s.accountHeader })).body.data.name, "候选二");
  } finally {
    await e.close();
  }
});

test("编辑与删除冲突不会静默复活已删对象，恢复必须显式选择", async () => {
  const e = await environment();
  try {
    const s = await setup(e, "conflict_delete_edit");
    const post = (path, key, body) => e.request(path, { method: "POST", cookie: s.cookie, headers: { ...s.base, "Idempotency-Key": key }, body });
    const project = await post("/projects", "create", { id: "p", name: "原始项目", color: "#123456" });
    assert.equal(project.status, 201);
    assert.equal((await post("/tasks", "task", { id: "t", title: "任务", projectId: "p" })).status, 201);
    const removed = await e.request("/projects/p", { method: "DELETE", cookie: s.cookie, headers: { ...s.base, "Idempotency-Key": "delete", "If-Match": project.etag } });
    assert.equal(removed.status, 204);

    const before = await e.request("/sync/snapshot", { cookie: s.cookie, headers: s.accountHeader });
    assert.deepEqual(before.body.data.projects, []);
    assert.equal(before.body.data.tasks[0].projectId, null);

    const conflict = await post("/sync/conflicts", "candidate", { entity: "projects", entityId: "p", candidate: { ...project.body.data, name: "离线编辑后" }, clientModifiedAt: "2026-11-14T00:00:00Z" });
    assert.equal(conflict.status, 201);
    const conflictId = conflict.body.data.id;
    const detail = await e.request(`/sync/conflicts/${conflictId}`, { cookie: s.cookie, headers: s.accountHeader });
    assert.equal(detail.body.data.current.deleted, true);
    const server = detail.body.data.candidates.find((candidate) => candidate.id === "server");
    const offline = detail.body.data.candidates.find((candidate) => candidate.id !== "server");
    assert.equal(server.deleted, true);
    assert.equal(offline.data.name, "离线编辑后");

    const events = eventCount(e, s.account);
    const resolve = (key, body) => post(`/sync/conflicts/${conflictId}/resolve`, key, body);
    const stale = await resolve("resolve-stale", { selectedCandidateId: offline.id, baseResourceRevision: project.body.data.revision, baseConflictRevision: detail.body.data.revision });
    assert.equal(stale.status, 409);
    const stillDeleted = await e.request("/sync/snapshot", { cookie: s.cookie, headers: s.accountHeader });
    assert.deepEqual(stillDeleted.body.data.projects, []);
    assert.equal(stillDeleted.body.data.tasks[0].projectId, null);
    assert.equal((await e.request(`/sync/conflicts/${conflictId}`, { cookie: s.cookie, headers: s.accountHeader })).body.data.state, "open");
    assert.equal(eventCount(e, s.account), events);

    const keptDeleted = await resolve("resolve-server", { selectedCandidateId: "server", baseResourceRevision: 2, baseConflictRevision: detail.body.data.revision });
    assert.equal(keptDeleted.status, 200);
    const afterKeep = await e.request("/sync/snapshot", { cookie: s.cookie, headers: s.accountHeader });
    assert.deepEqual(afterKeep.body.data.projects, []);
    assert.equal(afterKeep.body.data.tasks[0].projectId, null);

    const recovered = await post(`/sync/conflicts/${conflictId}/recoveries`, "recover", { candidateId: offline.id, baseResourceRevision: keptDeleted.body.data.revision, baseConflictRevision: conflict.body.data.revision + 1 });
    assert.equal(recovered.status, 200);
    assert.equal(recovered.body.data.name, "离线编辑后");
    const afterRecover = await e.request("/sync/snapshot", { cookie: s.cookie, headers: s.accountHeader });
    assert.equal(afterRecover.body.data.projects.length, 1);
    assert.equal(afterRecover.body.data.projects[0].name, "离线编辑后");
    assert.equal(afterRecover.body.data.tasks[0].projectId, null, "恢复项目不应自动重建已解绑的任务关联");
  } finally {
    await e.close();
  }
});

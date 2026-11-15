import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../server/app.js";
import { listenForHttp } from "./listen.mjs";

// 删除冲突：本机离线删除、另一台设备修改或删除同一对象时的候选、结算与代次边界。
async function environment() {
  const instance = createApp({ dbPath: ":memory:", mailer: { async sendMail() {} } });
  const server = await listenForHttp(instance.app);
  const base = "http://127.0.0.1:" + server.address().port + "/api/v1";
  let key = 0;
  async function request(path, { method = "GET", body, headers = {}, cookie } = {}) {
    const response = await fetch(base + path, {
      method,
      headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    return { status: response.status, data: text ? JSON.parse(text) : null, cookie: response.headers.get("set-cookie")?.split(";")[0], etag: response.headers.get("etag") };
  }
  async function dispose() { await new Promise((resolve) => server.close(resolve)); instance.close(); }
  return { request, dispose, db: instance.db, nextKey: () => "op-" + (++key) };
}

async function account(e, username) {
  const reg = await e.request("/auth/register", { method: "POST", body: { username, password: "long-password-123" } });
  const id = reg.data.data.account.id;
  const snapshot = await e.request("/sync/snapshot", { cookie: reg.cookie, headers: { "X-Account-Id": id } });
  return { id, cookie: reg.cookie, epoch: snapshot.data.meta.dataEpoch, revision: snapshot.data.meta.dataRevision };
}

function writer(e, who) {
  return (path, body, { method = "POST", headers = {} } = {}) =>
    e.request(path, { method, cookie: who.cookie, headers: { "X-Account-Id": who.id, "X-Data-Epoch": who.epoch, "Idempotency-Key": e.nextKey(), ...headers }, body });
}

test("离线删除遇到版本冲突：保留本机删除意图，服务端内容可选保留", async () => {
  const e = await environment();
  try {
    const a = await account(e, "delete_conflict_a");
    const w = writer(e, a);
    const project = await w("/projects", { id: "p1", name: "毕业设计", color: "#334155" });
    assert.equal(project.status, 201);
    const created = await w("/tasks", { id: "t1", title: "写开题报告", projectId: "p1" });
    assert.equal(created.status, 201);
    const before = created.data.data;

    // 另一台设备修改任务（版本 1 -> 2）。
    const edited = await w("/tasks/t1", { changes: { title: "写开题报告（终稿）" }, clientModifiedAt: new Date().toISOString() }, { method: "PATCH", headers: { "If-Match": '"tasks-t1-' + a.epoch + '-1"' } });
    assert.equal(edited.status, 200);

    // 本机基于旧版本删除：版本过期。
    const rejected = await w("/tasks/t1", undefined, { method: "DELETE", headers: { "If-Match": '"tasks-t1-' + a.epoch + '-1"' } });
    assert.equal(rejected.status, 412);

    // 删除状态检查给出明确证据，而不是靠猜 404。
    const state = await e.request("/tasks/t1/deletion", { cookie: a.cookie, headers: { "X-Account-Id": a.id, "X-Data-Epoch": a.epoch } });
    assert.equal(state.status, 200);
    assert.deepEqual(state.data.data, { id: "t1", deleted: false, revision: 2 });

    // 提交删除候选：候选里带 deleted 标记与本机最后已知内容。
    const submitted = await w("/sync/conflicts", { entity: "tasks", entityId: "t1", deleted: true, candidate: before, clientModifiedAt: "2026-11-14T10:00:00.000Z", deviceId: "web" });
    assert.equal(submitted.status, 201);
    const conflict = submitted.data.data;
    assert.equal(conflict.state, "open");
    assert.equal(conflict.candidates.length, 2);
    const local = conflict.candidates.find((item) => item.id !== "server");
    assert.equal(local.deleted, true);
    assert.equal(local.data.title, "写开题报告");
    const server = conflict.candidates.find((item) => item.id === "server");
    assert.equal(server.data.title, "写开题报告（终稿）");

    // 选择保留服务端版本：内容与关联都保留，冲突关闭。
    const resolved = await w("/sync/conflicts/" + conflict.id + "/resolve", { selectedCandidateId: "server", baseResourceRevision: 2, baseConflictRevision: conflict.revision });
    assert.equal(resolved.status, 200);
    const detail = await e.request("/tasks/t1", { cookie: a.cookie, headers: { "X-Account-Id": a.id } });
    assert.equal(detail.status, 200);
    assert.equal(detail.data.data.title, "写开题报告（终稿）");
    assert.equal(detail.data.data.projectId, "p1");
    const after = await e.request("/sync/conflicts/" + conflict.id, { cookie: a.cookie, headers: { "X-Account-Id": a.id } });
    assert.equal(after.data.data.state, "resolved");
  } finally { await e.dispose(); }
});

test("选择确认删除：与普通删除一致地解除关联、保留专注记录，并在同一事务内写事件", async () => {
  const e = await environment();
  try {
    const a = await account(e, "delete_settle_a");
    const w = writer(e, a);
    await w("/projects", { id: "p1", name: "课程设计", color: "#334155" });
    const task = await w("/tasks", { id: "t1", title: "实现后端", projectId: "p1" });
    assert.equal(task.status, 201);
    // 先完成一轮专注，确保删除任务后记录仍在。
    await e.db.prepare("INSERT INTO records VALUES(?,?,?,?,?,0)").run(a.id, "sessions", "s1", 1, JSON.stringify({ id: "s1", date: "2026-11-14", minutes: 25, taskId: "t1" }));

    const edited = await w("/tasks/t1", { changes: { description: "服务端补充的说明" }, clientModifiedAt: new Date().toISOString() }, { method: "PATCH", headers: { "If-Match": '"tasks-t1-' + a.epoch + '-1"' } });
    assert.equal(edited.status, 200);

    const submitted = await w("/sync/conflicts", { entity: "tasks", entityId: "t1", deleted: true, candidate: task.data.data, clientModifiedAt: "2026-11-14T10:00:00.000Z" });
    assert.equal(submitted.status, 201);
    const conflict = submitted.data.data;
    const local = conflict.candidates.find((item) => item.id !== "server");

    const resolved = await w("/sync/conflicts/" + conflict.id + "/resolve", { selectedCandidateId: local.id, baseResourceRevision: 2, baseConflictRevision: conflict.revision });
    assert.equal(resolved.status, 200);

    // 任务已删除，关联解除，专注记录保留并解除任务关联，项目仍在。
    assert.equal((await e.request("/tasks/t1", { cookie: a.cookie, headers: { "X-Account-Id": a.id } })).status, 404);
    const sessions = await e.request("/focus-sessions", { cookie: a.cookie, headers: { "X-Account-Id": a.id } });
    assert.equal(sessions.data.data.length, 1);
    assert.equal(sessions.data.data[0].id, "s1");
    assert.equal(sessions.data.data[0].taskId, null);
    const project = await e.request("/projects/p1", { cookie: a.cookie, headers: { "X-Account-Id": a.id } });
    assert.equal(project.status, 200);
    const kinds = e.db.prepare("SELECT entity,action FROM events WHERE space_id=? AND entity='tasks' ORDER BY seq DESC LIMIT 1").get(a.id);
    assert.deepEqual({ ...kinds }, { entity: "tasks", action: "delete" });
  } finally { await e.dispose(); }
});

test("选择期间目标对象再次变化：拒绝旧选择且不部分写入", async () => {
  const e = await environment();
  try {
    const a = await account(e, "delete_third_change_a");
    const w = writer(e, a);
    const created = await w("/tasks", { id: "t1", title: "第一版" });
    const before = created.data.data;
    const first = await w("/tasks/t1", { changes: { title: "第二版" }, clientModifiedAt: new Date().toISOString() }, { method: "PATCH", headers: { "If-Match": '"tasks-t1-' + a.epoch + '-1"' } });
    assert.equal(first.status, 200);
    const submitted = await w("/sync/conflicts", { entity: "tasks", entityId: "t1", deleted: true, candidate: before, clientModifiedAt: "2026-11-14T10:00:00.000Z" });
    const conflict = submitted.data.data;
    const local = conflict.candidates.find((item) => item.id !== "server");

    // 用户选择前，另一台设备又改了一次（2 -> 3）。
    const again = await w("/tasks/t1", { changes: { title: "第三版" }, clientModifiedAt: new Date().toISOString() }, { method: "PATCH", headers: { "If-Match": '"tasks-t1-' + a.epoch + '-2"' } });
    assert.equal(again.status, 200);

    const stale = await w("/sync/conflicts/" + conflict.id + "/resolve", { selectedCandidateId: local.id, baseResourceRevision: 2, baseConflictRevision: conflict.revision });
    assert.equal(stale.status, 409);
    assert.equal(stale.data.code, "CONFLICT_STATE_CHANGED");
    const current = await e.request("/tasks/t1", { cookie: a.cookie, headers: { "X-Account-Id": a.id } });
    assert.equal(current.data.data.title, "第三版");
    const open = await e.request("/sync/conflicts/" + conflict.id, { cookie: a.cookie, headers: { "X-Account-Id": a.id } });
    assert.equal(open.data.data.state, "open");
    assert.equal(open.data.data.current.revision, 3);
  } finally { await e.dispose(); }
});

test("双方都已删除：删除检查给出已删除证据，不产生重复候选", async () => {
  const e = await environment();
  try {
    const a = await account(e, "both_deleted_a");
    const w = writer(e, a);
    await w("/tasks", { id: "t1", title: "同一目标" });
    const first = await w("/tasks/t1", undefined, { method: "DELETE", headers: { "If-Match": '"tasks-t1-' + a.epoch + '-1"' } });
    assert.equal(first.status, 204);
    // 第二台设备基于旧版本删除：记录已删除，服务端返回 404 而不是静默成功。
    const second = await w("/tasks/t1", undefined, { method: "DELETE", headers: { "If-Match": '"tasks-t1-' + a.epoch + '-1"' } });
    assert.equal(second.status, 404);
    const state = await e.request("/tasks/t1/deletion", { cookie: a.cookie, headers: { "X-Account-Id": a.id, "X-Data-Epoch": a.epoch } });
    assert.equal(state.status, 200);
    assert.equal(state.data.data.deleted, true);
    assert.equal(state.data.data.revision, 2);
    const conflicts = await e.request("/sync/conflicts", { cookie: a.cookie, headers: { "X-Account-Id": a.id } });
    assert.deepEqual(conflicts.data.data, []);
  } finally { await e.dispose(); }
});

test("删除候选只允许任务和项目；幂等重放不新增重复候选；旧候选仍可解决", async () => {
  const e = await environment();
  try {
    const a = await account(e, "delete_limits_a");
    const w = writer(e, a);
    const created = await w("/tasks", { id: "t1", title: "边界" });
    await w("/tasks/t1", { changes: { title: "边界 2" }, clientModifiedAt: new Date().toISOString() }, { method: "PATCH", headers: { "If-Match": '"tasks-t1-' + a.epoch + '-1"' } });
    const settings = await w("/sync/conflicts", { entity: "settings", entityId: "settings", deleted: true, candidate: {} });
    assert.equal(settings.status, 422);
    const timer = await w("/sync/conflicts", { entity: "timers", entityId: "timer-1", deleted: true, candidate: {} });
    assert.equal(timer.status, 422);

    const key = "delete-candidate-key";
    const body = { entity: "tasks", entityId: "t1", deleted: true, candidate: created.data.data, clientModifiedAt: "2026-11-14T10:00:00.000Z" };
    const first = await e.request("/sync/conflicts", { method: "POST", cookie: a.cookie, headers: { "X-Account-Id": a.id, "X-Data-Epoch": a.epoch, "Idempotency-Key": key }, body });
    assert.equal(first.status, 201);
    const replay = await e.request("/sync/conflicts", { method: "POST", cookie: a.cookie, headers: { "X-Account-Id": a.id, "X-Data-Epoch": a.epoch, "Idempotency-Key": key }, body });
    assert.equal(replay.status, 201);
    assert.equal(replay.data.data.id, first.data.data.id);
    const detail = await e.request("/sync/conflicts/" + first.data.data.id, { cookie: a.cookie, headers: { "X-Account-Id": a.id } });
    assert.equal(detail.data.data.candidates.length, 2);

    // 旧客户端提交的普通候选（没有 deleted 字段）仍然可以解决。
    const plain = await w("/sync/conflicts", { entity: "tasks", entityId: "t1", candidate: { ...created.data.data, title: "旧候选" }, clientModifiedAt: "2026-11-14T11:00:00.000Z" });
    assert.equal(plain.status, 201);
    const plainConflict = plain.data.data;
    const plainLocal = plainConflict.candidates.filter((item) => item.id !== "server").at(-1);
    assert.equal(plainLocal.deleted, false);
    const resolved = await w("/sync/conflicts/" + plainConflict.id + "/resolve", { selectedCandidateId: plainLocal.id, baseResourceRevision: 2, baseConflictRevision: plainConflict.revision });
    assert.equal(resolved.status, 200);
    assert.equal(resolved.data.data.title, "旧候选");
  } finally { await e.dispose(); }
});

test("旧数据代次：删除与删除检查都被拒绝，且不影响新代次", async () => {
  const e = await environment();
  try {
    const a = await account(e, "delete_epoch_a");
    const w = writer(e, a);
    const created = await w("/tasks", { id: "t1", title: "代次" });
    const snapshot = await e.request("/sync/snapshot", { cookie: a.cookie, headers: { "X-Account-Id": a.id } });
    const cleared = await w("/data/clear", { expectedDataRevision: snapshot.data.meta.dataRevision });
    assert.equal(cleared.status, 200);

    const deletion = await e.request("/tasks/t1/deletion", { cookie: a.cookie, headers: { "X-Account-Id": a.id, "X-Data-Epoch": a.epoch } });
    assert.equal(deletion.status, 410);
    assert.equal(deletion.data.code, "DATA_EPOCH_MISMATCH");
    const conflict = await w("/sync/conflicts", { entity: "tasks", entityId: "t1", deleted: true, candidate: created.data.data });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.data.code, "DATA_EPOCH_MISMATCH");
  } finally { await e.dispose(); }
});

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
  return {
    cookie: registered.cookie,
    account,
    accountHeader,
    base: { ...accountHeader, "X-Data-Epoch": snapshot.body.meta.dataEpoch },
    snapshot,
  };
}

const eventCount = (e, account) => e.db.prepare("SELECT COUNT(*) AS count FROM events WHERE space_id=?").get(account).count;

test("相同编号相同内容建议跳过，相同编号不同内容列为冲突", async () => {
  const e = await environment();
  try {
    const s = await setup(e, "dedupe_same_id");
    const post = (path, key, body) => e.request(path, { method: "POST", cookie: s.cookie, headers: { ...s.base, "Idempotency-Key": key }, body });
    const project = await post("/projects", "project", { id: "p1", name: "项目甲", color: "#123456" });
    assert.equal(project.status, 201);
    assert.equal((await post("/tasks", "task", { id: "t1", title: "任务甲", projectId: "p1", priority: "medium", status: "todo", estimatedMinutes: 30 })).status, 201);
    const timer = await post("/focus-timers", "timer", { id: "timer-1", sessionId: "session-1", durationSeconds: 1500, remainingSeconds: 1500, deadlineAt: new Date(Date.now() + 600000).toISOString(), timeZone: "Asia/Shanghai" });
    assert.equal(timer.status, 201);
    const finished = await e.request("/focus-timers/timer-1", { method: "PATCH", cookie: s.cookie, headers: { ...s.base, "Idempotency-Key": "finish", "If-Match": timer.etag }, body: { action: "complete" } });
    assert.equal(finished.status, 200);

    const storedProject = (await e.request("/projects/p1", { cookie: s.cookie, headers: s.accountHeader })).body.data;
    const storedTask = (await e.request("/tasks/t1", { cookie: s.cookie, headers: s.accountHeader })).body.data;
    const storedSession = (await e.request("/focus-sessions", { cookie: s.cookie, headers: s.accountHeader })).body.data[0];
    const before = await e.request("/sync/snapshot", { cookie: s.cookie, headers: s.accountHeader });
    assert.equal(before.body.data.settings.name, "dedupe_same_id");

    const backup = {
      version: 1,
      projects: [{ ...storedProject }],
      tasks: [{ ...storedTask }],
      sessions: [{ id: storedSession.id, date: storedSession.date, minutes: storedSession.minutes, taskId: storedSession.taskId }],
      settings: { name: "导入设置", dailyGoal: 120, focusMinutes: 25, theme: "light" },
    };
    const preview = await post("/data/import-previews", "preview-identical", { backup });
    assert.equal(preview.status, 201);
    const items = preview.body.data.items;
    assert.equal(items.find((item) => item.key === "projects:p1").classification, "identical");
    assert.equal(items.find((item) => item.key === "tasks:t1").classification, "identical");
    assert.equal(items.find((item) => item.key === "sessions:session-1").classification, "identical");

    const afterPreview = await e.request("/sync/snapshot", { cookie: s.cookie, headers: s.accountHeader });
    assert.deepEqual(afterPreview.body.data, before.body.data, "预览不应修改账号数据");
    assert.equal(afterPreview.body.meta.dataRevision, before.body.meta.dataRevision);

    const identicalCommit = await post(`/data/import-previews/${preview.body.data.id}/commit`, "commit-identical", {});
    assert.equal(identicalCommit.status, 200);
    assert.deepEqual(identicalCommit.body.data.counts, { created: 0, updated: 0, skipped: 3 });
    const afterIdentical = await e.request("/sync/snapshot", { cookie: s.cookie, headers: s.accountHeader });
    assert.equal(afterIdentical.body.data.projects.length, 1);
    assert.equal(afterIdentical.body.data.tasks.length, 1);
    assert.equal(afterIdentical.body.data.sessions.length, 1);
    assert.equal(afterIdentical.body.data.settings.name, "dedupe_same_id", "未确认的设置不能被顺带覆盖");

    const changed = structuredClone(backup);
    changed.projects[0].name = "被改的名字";
    const conflictPreview = await post("/data/import-previews", "preview-conflict", { backup: changed });
    assert.equal(conflictPreview.status, 201);
    assert.equal(conflictPreview.body.data.items.find((item) => item.key === "projects:p1").classification, "conflict");

    const events = eventCount(e, s.account);
    const undecided = await post(`/data/import-previews/${conflictPreview.body.data.id}/commit`, "commit-undecided", {});
    assert.equal(undecided.status, 422);
    assert.equal(undecided.body.code, "IMPORT_DECISION_REQUIRED");
    assert.equal(eventCount(e, s.account), events);
    assert.equal((await e.request("/projects/p1", { cookie: s.cookie, headers: s.accountHeader })).body.data.name, "项目甲");

    const replaced = await post(`/data/import-previews/${conflictPreview.body.data.id}/commit`, "commit-replace", { choices: { "projects:p1": "replace" } });
    assert.equal(replaced.status, 200);
    assert.deepEqual(replaced.body.data.counts, { created: 0, updated: 1, skipped: 2 });
    const afterReplace = await e.request("/sync/snapshot", { cookie: s.cookie, headers: s.accountHeader });
    assert.equal(afterReplace.body.data.projects.length, 1);
    assert.equal(afterReplace.body.data.projects[0].id, "p1");
    assert.equal(afterReplace.body.data.projects[0].name, "被改的名字");
  } finally {
    await e.close();
  }
});

test("不同编号同名只提示疑似重复，确认后才追加新项目", async () => {
  const e = await environment();
  try {
    const s = await setup(e, "dedupe_same_name");
    const post = (path, key, body) => e.request(path, { method: "POST", cookie: s.cookie, headers: { ...s.base, "Idempotency-Key": key }, body });
    assert.equal((await post("/projects", "existing", { id: "p1", name: "数学", color: "#123456" })).status, 201);
    const before = await e.request("/sync/snapshot", { cookie: s.cookie, headers: s.accountHeader });

    const backup = {
      version: 1,
      projects: [{ id: "p2", name: " 数学 ", color: "#654321", description: "", icon: "book-open", category: "个人学习", dueDate: "", createdAt: "2026-01-01T00:00:00.000Z" }],
      tasks: [],
      sessions: [],
      settings: { name: "导入设置", dailyGoal: 120, focusMinutes: 25, theme: "light" },
    };
    const preview = await post("/data/import-previews", "preview-duplicate", { backup });
    assert.equal(preview.status, 201);
    const item = preview.body.data.items.find((entry) => entry.key === "projects:p2");
    assert.equal(item.classification, "possible_duplicate");
    assert.equal(item.existingId, "p1");
    const afterPreview = await e.request("/sync/snapshot", { cookie: s.cookie, headers: s.accountHeader });
    assert.deepEqual(afterPreview.body.data, before.body.data);

    const events = eventCount(e, s.account);
    const undecided = await post(`/data/import-previews/${preview.body.data.id}/commit`, "commit-undecided", {});
    assert.equal(undecided.status, 422);
    assert.equal(undecided.body.code, "IMPORT_DECISION_REQUIRED");
    assert.equal(eventCount(e, s.account), events);

    const created = await post(`/data/import-previews/${preview.body.data.id}/commit`, "commit-new", { choices: { "projects:p2": "new" } });
    assert.equal(created.status, 200);
    assert.deepEqual(created.body.data.counts, { created: 1, updated: 0, skipped: 0 });
    const afterCreate = await e.request("/sync/snapshot", { cookie: s.cookie, headers: s.accountHeader });
    assert.equal(afterCreate.body.data.projects.length, 2);
    assert.equal(afterCreate.body.data.projects.find((project) => project.id === "p1").name, "数学");
    assert.equal(afterCreate.body.data.projects.find((project) => project.id === "p2").name, "数学");

    const third = await post("/data/import-previews", "preview-third", {
      backup: { ...backup, projects: [{ ...backup.projects[0], id: "p3" }] },
    });
    assert.equal(third.body.data.items[0].classification, "possible_duplicate");
    const skipped = await post(`/data/import-previews/${third.body.data.id}/commit`, "commit-skip", { choices: { "projects:p3": "skip" } });
    assert.equal(skipped.status, 200);
    assert.deepEqual(skipped.body.data.counts, { created: 0, updated: 0, skipped: 1 });
    assert.equal((await e.request("/sync/snapshot", { cookie: s.cookie, headers: s.accountHeader })).body.data.projects.length, 2);
  } finally {
    await e.close();
  }
});

test("跳过项目时任务关联映射有效，失败不部分导入且设置需单独确认", async () => {
  const e = await environment();
  try {
    const s = await setup(e, "import_mapping");
    const post = (path, key, body) => e.request(path, { method: "POST", cookie: s.cookie, headers: { ...s.base, "Idempotency-Key": key }, body });
    assert.equal((await post("/projects", "existing", { id: "p1", name: "课程", color: "#123456" })).status, 201);
    const before = await e.request("/sync/snapshot", { cookie: s.cookie, headers: s.accountHeader });
    assert.equal(before.body.data.settings.name, "import_mapping");

    const backup = {
      version: 1,
      projects: [{ id: "p1", name: "导入版课程", color: "#123456", description: "", icon: "book-open", category: "个人学习", dueDate: "", createdAt: "2026-01-01T00:00:00.000Z" }],
      tasks: [{ id: "t1", title: "导入任务", description: "", projectId: "p1", dueDate: "", priority: "medium", status: "todo", estimatedMinutes: 30, createdAt: "2026-01-01T00:00:00.000Z", completedAt: null }],
      sessions: [{ id: "s1", date: "2026-01-01", minutes: 25, taskId: "t1" }],
      settings: { name: "备份设置", dailyGoal: 90, focusMinutes: 30, theme: "dark" },
    };
    const preview = await post("/data/import-previews", "preview", { backup });
    assert.equal(preview.status, 201);
    assert.equal(preview.body.data.items.find((item) => item.key === "projects:p1").classification, "conflict");

    const events = eventCount(e, s.account);
    const undecided = await post(`/data/import-previews/${preview.body.data.id}/commit`, "commit-undecided", {});
    assert.equal(undecided.status, 422);
    assert.equal(undecided.body.code, "IMPORT_DECISION_REQUIRED");
    assert.equal(eventCount(e, s.account), events);
    const untouched = await e.request("/sync/snapshot", { cookie: s.cookie, headers: s.accountHeader });
    assert.equal(untouched.body.data.tasks.length, 0);
    assert.equal(untouched.body.data.sessions.length, 0);
    assert.equal(untouched.body.data.projects[0].name, "课程");
    assert.equal(untouched.body.data.settings.name, "import_mapping");

    const kept = await post(`/data/import-previews/${preview.body.data.id}/commit`, "commit-existing", { choices: { "projects:p1": "existing" } });
    assert.equal(kept.status, 200);
    assert.deepEqual(kept.body.data.counts, { created: 2, updated: 0, skipped: 1 });
    assert.equal(kept.body.data.mapping.projects.p1, "p1");
    assert.equal(kept.body.data.mapping.tasks.t1, "t1");
    assert.equal(kept.body.data.mapping.sessions.s1, "s1");
    const mapped = await e.request("/sync/snapshot", { cookie: s.cookie, headers: s.accountHeader });
    assert.equal(mapped.body.data.tasks[0].projectId, "p1");
    assert.equal(mapped.body.data.sessions[0].taskId, "t1");
    assert.equal(mapped.body.data.settings.name, "import_mapping", "设置必须单独确认");

    const skipBackup = {
      ...backup,
      tasks: [{ ...backup.tasks[0], id: "t9", title: "独立的导入任务" }],
      sessions: [{ id: "s9", date: "2026-01-02", minutes: 30, taskId: "t9" }],
    };
    const skipPreview = await post("/data/import-previews", "preview-skip", { backup: skipBackup });
    assert.equal(skipPreview.status, 201);
    const brokenEvents = eventCount(e, s.account);
    const broken = await post(`/data/import-previews/${skipPreview.body.data.id}/commit`, "commit-broken", { choices: { "projects:p1": "skip" } });
    assert.equal(broken.status, 422);
    assert.equal(broken.body.code, "INVALID_IMPORT_REFERENCE");
    assert.equal(eventCount(e, s.account), brokenEvents);
    const afterBroken = await e.request("/sync/snapshot", { cookie: s.cookie, headers: s.accountHeader });
    assert.equal(afterBroken.body.data.projects.length, 1);
    assert.equal(afterBroken.body.data.tasks.length, 1);
    assert.equal(afterBroken.body.data.sessions.length, 1);

    const retried = await post(`/data/import-previews/${skipPreview.body.data.id}/commit`, "commit-retry", { choices: { "projects:p1": "existing" }, importSettings: true });
    assert.equal(retried.status, 200);
    assert.deepEqual(retried.body.data.counts, { created: 2, updated: 0, skipped: 1 });
    const finalSnapshot = await e.request("/sync/snapshot", { cookie: s.cookie, headers: s.accountHeader });
    assert.equal(finalSnapshot.body.data.tasks.find((task) => task.id === "t9").projectId, "p1");
    assert.equal(finalSnapshot.body.data.sessions.find((session) => session.id === "s9").taskId, "t9");
    assert.equal(finalSnapshot.body.data.settings.name, "备份设置");
    assert.equal(finalSnapshot.body.data.projects.length, 1);
    assert.equal(finalSnapshot.body.data.projects[0].name, "课程");
  } finally {
    await e.close();
  }
});

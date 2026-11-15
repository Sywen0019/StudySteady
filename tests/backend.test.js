import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../server/app.js";
import { listenForHttp } from "./listen.mjs";

async function environment() {
  const mail = [];
  const instance = createApp({ dbPath: ":memory:", mailer: { async sendMail(message) { mail.push(message); } } });
  const server = await listenForHttp(instance.app);
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  async function request(path, { method = "GET", body, headers = {}, cookie } = {}) {
    const response = await fetch(`${base}${path}`, { method, headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    const text = await response.text();
    return { status: response.status, data: text ? JSON.parse(text) : null, cookie: response.headers.get("set-cookie")?.split(";")[0], etag: response.headers.get("etag") };
  }
  async function dispose() { await new Promise((resolve) => server.close(resolve)); instance.close(); }
  return { request, dispose, mail, db: instance.db, runMaintenance: instance.runMaintenance };
}

test("resource lists paginate with signed account, entity and epoch scoped cursors", async () => {
  const e = await environment();
  try {
    const a = await e.request("/auth/register", { method: "POST", body: { username: "pagination_a", password: "long-password-a" } });
    const b = await e.request("/auth/register", { method: "POST", body: { username: "pagination_b", password: "long-password-b" } });
    const account = a.data.data.account.id, other = b.data.data.account.id;
    const headers = { "X-Account-Id": account }, h2 = { "X-Account-Id": other };
    const initial = await e.request("/sync/snapshot", { cookie: a.cookie, headers });
    const epoch = initial.data.meta.dataEpoch;
    for (let i=0;i<5;i++) {
      const created = await e.request("/projects", { method:"POST", cookie:a.cookie, headers:{ ...headers, "X-Data-Epoch":epoch, "Idempotency-Key":`page-${i}` }, body:{ id:`p-${i}`,name:`项目 ${i}`,color:"#123456" } });
      assert.equal(created.status,201);
    }
    const first = await e.request("/projects?limit=2", { cookie:a.cookie,headers });
    assert.deepEqual(first.data.data.map(x=>x.id),["p-4","p-3"]);
    assert.equal(first.data.meta.hasMore,true);
    const cursor=first.data.meta.nextCursor;
    const second=await e.request(`/projects?limit=2&cursor=${encodeURIComponent(cursor)}`,{cookie:a.cookie,headers});
    assert.deepEqual(second.data.data.map(x=>x.id),["p-2","p-1"]);
    const third=await e.request(`/projects?limit=2&cursor=${encodeURIComponent(second.data.meta.nextCursor)}`,{cookie:a.cookie,headers});
    assert.deepEqual(third.data.data.map(x=>x.id),["p-0"]);
    assert.equal(third.data.meta.hasMore,false);
    assert.equal(third.data.meta.nextCursor,null);
    assert.equal((await e.request(`/tasks?cursor=${encodeURIComponent(cursor)}`,{cookie:a.cookie,headers})).status,400);
    assert.equal((await e.request(`/projects?cursor=${encodeURIComponent(cursor)}`,{cookie:b.cookie,headers:h2})).status,400);
    assert.equal((await e.request(`/projects?cursor=${encodeURIComponent(cursor+"x")}`,{cookie:a.cookie,headers})).status,400);
    assert.equal((await e.request("/projects?limit=201",{cookie:a.cookie,headers})).status,400);
    for(let i=0;i<3;i++)e.db.prepare("INSERT INTO records VALUES(?,?,?,?,?,0)").run(account,"sessions",`s-${i}`,1,JSON.stringify({id:`s-${i}`,minutes:1,date:"2026-11-14"}));
    const sessions=await e.request("/focus-sessions?limit=2",{cookie:a.cookie,headers});
    assert.equal(sessions.data.data.length,2);assert.equal(sessions.data.meta.hasMore,true);
    const snapshot=await e.request("/sync/snapshot",{cookie:a.cookie,headers});
    const reset=await e.request("/data/clear",{method:"POST",cookie:a.cookie,headers:{...headers,"X-Data-Epoch":epoch,"Idempotency-Key":"page-reset"},body:{expectedDataRevision:snapshot.data.meta.dataRevision}});
    assert.equal(reset.status,200);
    assert.equal((await e.request(`/projects?cursor=${encodeURIComponent(cursor)}`,{cookie:a.cookie,headers})).status,409);
  } finally { await e.dispose(); }
});

test("resource endpoints reject invalid types, overlong values and injected fields", async () => {
  const e = await environment();
  try {
    const reg = await e.request("/auth/register", { method: "POST", body: { username: "validation", password: "long-password-a" } });
    const h = { "X-Account-Id": reg.data.data.account.id };
    const snapshot = await e.request("/sync/snapshot", { cookie: reg.cookie, headers: h });
    const base = { ...h, "X-Data-Epoch": snapshot.data.meta.dataEpoch };
    let n = 0;
    const post = (path, body) => e.request(path, { method: "POST", cookie: reg.cookie, headers: { ...base, "Idempotency-Key": `bad-${++n}` }, body });
    assert.equal((await post("/projects", { id: "p1", name: "X", color: "#123456", injected: { internal: true } })).status, 422);
    assert.equal((await post("/projects", { id: "p2", name: "X".repeat(1001), color: "#123456" })).status, 422);
    assert.equal((await post("/tasks", { id: "t1", title: "X", description: { bad: true } })).status, 422);
    assert.equal((await post("/tasks", { id: "t2", title: "X", projectId: [] })).status, 422);
    assert.equal((await post("/focus-timers", { id: "timer", sessionId: [], durationSeconds: 1500 })).status, 422);
    assert.equal((await post("/focus-timers", { id: "timer", durationSeconds: 1500, timeZone: "Not/A_Timezone" })).status, 422);
    assert.equal((await post("/focus-timers", { id: "timer", durationSeconds: 1500, extra: "unexpected" })).status, 422);
    const settings = await e.request("/settings", { cookie: reg.cookie, headers: h });
    const invalidSettings = await e.request("/settings", { method: "PATCH", cookie: reg.cookie, headers: { ...base, "Idempotency-Key": "settings-bad", "If-Match": settings.etag }, body: { changes: { name: { bad: true } } } });
    assert.equal(invalidSettings.status, 422);
    const malformedSettings = await e.request("/settings", { method: "PATCH", cookie: reg.cookie, headers: { ...base, "Idempotency-Key": "settings-array", "If-Match": settings.etag }, body: { changes: [] } });
    assert.equal(malformedSettings.status, 422);
    const valid = await post("/projects", { id: "valid", name: "X", color: "#123456" });
    assert.equal(valid.status, 201);
    const badCandidate = await post("/sync/conflicts", { entity: "projects", entityId: "valid", candidate: { ...valid.data.data, injected: "malicious" } });
    assert.equal(badCandidate.status, 422);
    const after = await e.request("/sync/snapshot", { cookie: reg.cookie, headers: h });
    assert.equal(after.data.data.projects.length, 1);
    assert.equal(after.data.data.tasks.length, 0);
    assert.equal(after.data.data.timer, null);
  } finally { await e.dispose(); }
});

test("successful authentication rotates the device credential while preserving other grants and pending logout", async () => {
  const e = await environment();
  try {
    const a = await e.request("/auth/register", { method: "POST", body: { username: "rotate_a", password: "long-password-a" } });
    const b = await e.request("/auth/register", { method: "POST", cookie: a.cookie, body: { username: "rotate_b", password: "long-password-b" } });
    assert.equal(b.status, 201);
    assert.ok(b.cookie);
    assert.notEqual(b.cookie, a.cookie);
    const old = await e.request("/auth/me", { cookie: a.cookie, headers: { "X-Account-Id": a.data.data.account.id } });
    assert.equal(old.status, 401);
    const session = await e.request("/auth/session", { cookie: b.cookie });
    assert.deepEqual(new Set(session.data.data.map(x => x.account.id)), new Set([a.data.data.account.id, b.data.data.account.id]));
    const pending = { grantId: a.data.data.grantId };
    assert.equal((await e.request("/auth/logout", { method: "POST", cookie: b.cookie, body: pending })).status, 200);
    assert.equal((await e.request("/auth/logout", { method: "POST", cookie: b.cookie, body: pending })).status, 200);
    assert.equal((await e.request("/auth/me", { cookie: b.cookie, headers: { "X-Account-Id": b.data.data.account.id } })).status, 200);
  } finally { await e.dispose(); }
});

test("recovering a deleted project candidate detaches tasks atomically", async () => {
  const e = await environment();
  try {
    const reg = await e.request("/auth/register", { method: "POST", body: { username: "restore_delete", password: "long-password-a" } });
    const h = { "X-Account-Id": reg.data.data.account.id };
    const snapshot = await e.request("/sync/snapshot", { cookie: reg.cookie, headers: h });
    const base = { ...h, "X-Data-Epoch": snapshot.data.meta.dataEpoch };
    const project = await e.request("/projects", { method: "POST", cookie: reg.cookie, headers: { ...base, "Idempotency-Key": "p" }, body: { id: "p", name: "Original", color: "#123456" } });
    assert.equal((await e.request("/projects/p", { method: "DELETE", cookie: reg.cookie, headers: { ...base, "Idempotency-Key": "delete", "If-Match": project.etag } })).status, 204);
    const conflict = await e.request("/sync/conflicts", { method: "POST", cookie: reg.cookie, headers: { ...base, "Idempotency-Key": "c" }, body: { entity: "projects", entityId: "p", candidate: { ...project.data.data, name: "Offline" } } });
    const c = conflict.data.data, offline = c.candidates.find(x => x.id !== "server");
    const resolved = await e.request(`/sync/conflicts/${c.id}/resolve`, { method: "POST", cookie: reg.cookie, headers: { ...base, "Idempotency-Key": "resolve" }, body: { selectedCandidateId: offline.id, baseResourceRevision: 2, baseConflictRevision: c.revision } });
    assert.equal(resolved.status, 200);
    assert.equal((await e.request("/tasks", { method: "POST", cookie: reg.cookie, headers: { ...base, "Idempotency-Key": "task" }, body: { id: "t", title: "Task", projectId: "p" } })).status, 201);
    const recovered = await e.request(`/sync/conflicts/${c.id}/recoveries`, { method: "POST", cookie: reg.cookie, headers: { ...base, "Idempotency-Key": "recover" }, body: { candidateId: "server", baseResourceRevision: resolved.data.data.revision, baseConflictRevision: c.revision + 1 } });
    assert.equal(recovered.status, 200);
    const after = await e.request("/sync/snapshot", { cookie: reg.cookie, headers: h });
    assert.equal(after.data.data.projects.length, 0);
    assert.equal(after.data.data.tasks[0].projectId, null);
  } finally { await e.dispose(); }
});

test("retention expires old changes and responses without allowing repeated writes", async () => {
  const e = await environment();
  try {
    const reg = await e.request("/auth/register", { method: "POST", body: { username: "retention", password: "retention-password" } });
    const h = { "X-Account-Id": reg.data.data.account.id };
    const snap = await e.request("/sync/snapshot", { cookie: reg.cookie, headers: h });
    const headers = { ...h, "X-Data-Epoch": snap.data.meta.dataEpoch, "Idempotency-Key": "old-project" };
    const body = { id: "old-project", name: "Project", color: "#123456" };
    assert.equal((await e.request("/projects", { method: "POST", cookie: reg.cookie, headers, body })).status, 201);
    e.db.prepare("UPDATE events SET created_at=?").run("2000-01-01T00:00:00.000Z");
    e.db.prepare("UPDATE operations SET created_at=?").run("2000-01-01T00:00:00.000Z");
    e.runMaintenance();
    const old = await e.request(`/sync/changes?cursor=${encodeURIComponent(snap.data.meta.cursor)}`, { cookie: reg.cookie, headers: h });
    assert.equal(old.status, 410);
    const retry = await e.request("/projects", { method: "POST", cookie: reg.cookie, headers, body });
    assert.equal(retry.status, 410);
    const fresh = await e.request("/sync/snapshot", { cookie: reg.cookie, headers: h });
    assert.equal(fresh.data.data.projects.length, 1);
    assert.equal((await e.request(`/sync/changes?cursor=${encodeURIComponent(fresh.data.meta.cursor)}`, { cookie: reg.cookie, headers: h })).status, 200);
  } finally { await e.dispose(); }
});

test("retention removes resolved conflict candidates after thirty days", async () => {
  const e = await environment();
  try {
    const reg = await e.request("/auth/register", { method: "POST", body: { username: "retention2", password: "retention-password" } });
    const h = { "X-Account-Id": reg.data.data.account.id };
    const snap = await e.request("/sync/snapshot", { cookie: reg.cookie, headers: h });
    const base = { ...h, "X-Data-Epoch": snap.data.meta.dataEpoch };
    const project = await e.request("/projects", { method: "POST", cookie: reg.cookie, headers: { ...base, "Idempotency-Key": "p" }, body: { id: "p", name: "Original", color: "#123456" } });
    const candidate = await e.request("/sync/conflicts", { method: "POST", cookie: reg.cookie, headers: { ...base, "Idempotency-Key": "c" }, body: { entity: "projects", entityId: "p", candidate: { ...project.data.data, name: "Offline" } } });
    const c = candidate.data.data;
    assert.equal((await e.request(`/sync/conflicts/${c.id}/resolve`, { method: "POST", cookie: reg.cookie, headers: { ...base, "Idempotency-Key": "resolve" }, body: { selectedCandidateId: "server", baseResourceRevision: project.data.data.revision, baseConflictRevision: c.revision } })).status, 200);
    e.db.prepare("UPDATE conflicts SET resolved_at=? WHERE id=?").run("2000-01-01T00:00:00.000Z", c.id);
    e.runMaintenance();
    assert.equal((await e.request(`/sync/conflicts/${c.id}`, { cookie: reg.cookie, headers: h })).status, 410);
    assert.equal(e.db.prepare("SELECT candidates FROM conflicts WHERE id=?").get(c.id).candidates, "[]");
    const replay = await e.request("/sync/conflicts", { method: "POST", cookie: reg.cookie, headers: { ...base, "Idempotency-Key": "c" }, body: { entity: "projects", entityId: "p", candidate: { ...project.data.data, name: "Offline" } } });
    assert.equal(replay.status, 410);
  } finally { await e.dispose(); }
});

test("accounts are isolated and retrying an operation does not duplicate it", async () => {
  const e = await environment();
  try {
    const one = await e.request("/auth/register", { method: "POST", body: { username: "student1", password: "long-password-1" } });
    const two = await e.request("/auth/register", { method: "POST", body: { username: "student2", password: "long-password-2" } });
    assert.equal(one.status, 201); assert.equal(two.status, 201);
    const account = one.data.data.account.id, other = two.data.data.account.id;
    const denied = await e.request("/sync/snapshot", { cookie: one.cookie, headers: { "X-Account-Id": other } });
    assert.equal(denied.status, 403);
    const snap = await e.request("/sync/snapshot", { cookie: one.cookie, headers: { "X-Account-Id": account } });
    const headers = { "X-Account-Id": account, "X-Data-Epoch": snap.data.meta.dataEpoch, "Idempotency-Key": "create-project" };
    const payload = { id: "project-1", name: "课程", color: "#123456" };
    const first = await e.request("/projects", { method: "POST", body: payload, headers, cookie: one.cookie });
    const retry = await e.request("/projects", { method: "POST", body: payload, headers, cookie: one.cookie });
    assert.equal(first.status, 201); assert.deepEqual(retry.data, first.data);
    const list = await e.request("/projects", { headers: { "X-Account-Id": account }, cookie: one.cookie });
    assert.equal(list.data.data.length, 1);
    const changed = await e.request("/projects", { method: "POST", body: { ...payload, name: "不同" }, headers, cookie: one.cookie });
    assert.equal(changed.status, 409);
  } finally { await e.dispose(); }
});

test("email recovery requires prior binding and revokes the account grants", async () => {
  const e = await environment();
  try {
    const reg = await e.request("/auth/register", { method: "POST", body: { username: "learner", password: "initial-password" } });
    const account = reg.data.data.account.id, headers = { "X-Account-Id": account };
    const blocked = await e.request("/auth/email/bind-requests", { method: "POST", cookie: reg.cookie, headers, body: { email: "test@example.com" } });
    assert.equal(blocked.status, 403);
    const send = await e.request("/auth/email/bind-requests", { method: "POST", cookie: reg.cookie, headers, body: { email: "test@example.com", password: "initial-password" } });
    assert.equal(send.status, 202);
    const token = e.mail.at(-1).text.match(/#bind=([\w-]+)/)[1];
    assert.equal((await e.request("/auth/email/confirm", { method: "POST", cookie: reg.cookie, headers, body: { token } })).status, 200);
    assert.equal((await e.request("/auth/password/reset-requests", { method: "POST", body: { username: "learner" } })).status, 202);
    const resetToken = e.mail.at(-1).text.match(/#reset=([\w-]+)/)[1];
    assert.equal((await e.request("/auth/password/reset", { method: "POST", body: { token: resetToken, password: "replacement-pass" } })).status, 200);
    assert.equal((await e.request("/auth/me", { cookie: reg.cookie, headers })).status, 403);
    assert.equal((await e.request("/auth/password/reset", { method: "POST", body: { token: resetToken, password: "replacement-pass" } })).status, 400);
  } finally { await e.dispose(); }
});

test("demo accounts belong to separate experiences and join codes are single use", async () => {
  const e = await environment();
  try {
    const first = await e.request("/demo/experiences", { method: "POST", body: {} });
    const other = await e.request("/demo/experiences", { method: "POST", body: {} });
    const a = first.data.data.accounts[0], b = other.data.data.accounts[0];
    assert.notEqual(a.id, b.id);
    const forbidden = await e.request("/sync/snapshot", { cookie: first.cookie, headers: { "X-Account-Id": b.id } });
    assert.equal(forbidden.status, 403);
    const issued = await e.request(`/demo/experiences/${first.data.data.experienceId}/join-codes`, { method: "POST", body: {}, cookie: first.cookie, headers: { "X-Account-Id": a.id } });
    assert.equal(issued.status, 201);
    const joined = await e.request("/demo/experiences/join", { method: "POST", body: { code: issued.data.data.code } });
    assert.equal(joined.data.data.accounts[0].id, a.id);
    const repeat = await e.request("/demo/experiences/join", { method: "POST", body: { code: issued.data.data.code } });
    assert.equal(repeat.status, 400);
  } finally { await e.dispose(); }
});

test("last active device logout ends one timer at the actual elapsed duration and retries safely", async () => {
  const e = await environment();
  try {
    const first = await e.request("/auth/register", { method: "POST", body: { username: "timeruser", password: "timer-password" } });
    const second = await e.request("/auth/login", { method: "POST", body: { username: "timeruser", password: "timer-password" } });
    const account = first.data.data.account.id, accountHeader = { "X-Account-Id": account };
    const snap = await e.request("/sync/snapshot", { cookie: first.cookie, headers: accountHeader });
    const headers = { ...accountHeader, "X-Data-Epoch": snap.data.meta.dataEpoch, "Idempotency-Key": "start-timer" };
    const started = await e.request("/focus-timers", { method: "POST", cookie: first.cookie, headers, body: { id: "timer-1", sessionId: "session-1", durationSeconds: 1500, remainingSeconds: 1500, deadlineAt: new Date(Date.now() + 900000).toISOString(), timeZone: "Asia/Shanghai" } });
    assert.equal(started.status, 201);
    const exit1 = await e.request("/auth/logout", { method: "POST", cookie: first.cookie, body: { grantId: first.data.data.grantId, timerId:"timer-1", baseRevision:started.data.data.revision } });
    assert.equal(exit1.data.data.timerOutcome, "continued");
    const body = { grantId: second.data.data.grantId, timerId:"timer-1", baseRevision:started.data.data.revision };
    const exit2 = await e.request("/auth/logout", { method: "POST", cookie: second.cookie, body });
    assert.equal(exit2.data.data.timerOutcome, "ended");
    const retry = await e.request("/auth/logout", { method: "POST", cookie: second.cookie, body });
    assert.deepEqual(retry.data, exit2.data);
    const again = await e.request("/auth/login", { method: "POST", cookie: second.cookie, body: { username: "timeruser", password: "timer-password" } });
    await e.request("/auth/logout", { method: "POST", cookie: again.cookie, body });
    const sessions = await e.request("/focus-sessions", { cookie: again.cookie, headers: accountHeader });
    assert.equal(sessions.status, 200);
    assert.equal(sessions.data.data.length, 1);
    assert.ok(sessions.data.data[0].minutes > 9.9 && sessions.data.data[0].minutes <= 10.1);
    assert.notEqual(again.data.data.grantId, second.data.data.grantId);
  } finally { await e.dispose(); }
});

test("explicit device departure ends a timer without revoking the login", async () => {
  const e = await environment();
  try {
    const reg = await e.request("/auth/register", { method: "POST", body: { username: "departuser", password: "depart-password" } });
    const account = reg.data.data.account.id, accountHeader = { "X-Account-Id": account };
    const snap = await e.request("/sync/snapshot", { cookie: reg.cookie, headers: accountHeader });
    const base = { ...accountHeader, "X-Data-Epoch": snap.data.meta.dataEpoch };
    const start = await e.request("/focus-timers", { method: "POST", cookie: reg.cookie, headers: { ...base, "Idempotency-Key": "start" }, body: { id: "timer-1", durationSeconds: 1500, remainingSeconds: 1500, deadlineAt: new Date(Date.now() + 900000).toISOString() } });
    const depart = await e.request("/focus-timers/timer-1/device-departures", { method: "POST", cookie: reg.cookie, headers: { ...base, "Idempotency-Key": "departure" }, body: { baseRevision: start.data.data.revision, clientOccurredAt: new Date().toISOString() } });
    assert.equal(depart.status, 200);
    assert.equal(depart.data.data.timerOutcome, "ended");
    assert.equal((await e.request("/auth/me", { cookie: reg.cookie, headers: accountHeader })).status, 200);
  } finally { await e.dispose(); }
});

test("logout without an explicit timer target cannot end a newer round", async () => {
  const e = await environment();
  try {
    const reg = await e.request("/auth/register", { method: "POST", body: { username: "oldexituser", password: "depart-password" } });
    const h={"X-Account-Id":reg.data.data.account.id}, snap=await e.request("/sync/snapshot",{cookie:reg.cookie,headers:h});
    const headers={...h,"X-Data-Epoch":snap.data.meta.dataEpoch,"Idempotency-Key":"new-round"};
    const started=await e.request("/focus-timers",{method:"POST",cookie:reg.cookie,headers,body:{id:"new-round",durationSeconds:1500,remainingSeconds:1500,deadlineAt:new Date(Date.now()+900000).toISOString()}});
    assert.equal(started.status,201);
    const logout=await e.request("/auth/logout",{method:"POST",cookie:reg.cookie,body:{grantId:reg.data.data.grantId}});
    assert.equal(logout.data.data.timerOutcome,"pending");
    const login=await e.request("/auth/login",{method:"POST",cookie:reg.cookie,body:{username:"oldexituser",password:"depart-password"}});
    const after=await e.request("/sync/snapshot",{cookie:login.cookie,headers:h});
    assert.equal(login.status,200);
    assert.equal(after.data.data.timer.id,"new-round");
    assert.equal(after.data.data.sessions.length,0);
  } finally { await e.dispose(); }
});

test("import decisions preserve associations and failed commits roll back completely", async () => {
  const e = await environment();
  try {
    const reg = await e.request("/auth/register", { method: "POST", body: { username: "importuser", password: "import-password" } });
    const account = reg.data.data.account.id, h = { "X-Account-Id": account };
    const snapshot = await e.request("/sync/snapshot", { cookie: reg.cookie, headers: h });
    const base = { ...h, "X-Data-Epoch": snapshot.data.meta.dataEpoch };
    await e.request("/projects", { method: "POST", cookie: reg.cookie, headers: { ...base, "Idempotency-Key": "existing" }, body: { id: "project-a", name: "Existing", color: "#123456" } });
    const backup = { version: 1, projects: [{ id: "project-a", name: "Imported", color: "#123456", description: "", icon: "code", category: "课程学习", dueDate: "", createdAt: "2026-01-01T00:00:00Z" }, { id: "project-b", name: "New", color: "#123456", description: "", icon: "code", category: "课程学习", dueDate: "", createdAt: "2026-01-01T00:00:00Z" }], tasks: [{ id: "task-a", title: "Task", description: "", projectId: "project-a", dueDate: "", priority: "medium", status: "todo", estimatedMinutes: 30, createdAt: "2026-01-01T00:00:00Z", completedAt: null }], sessions: [{ id: "session-a", date: "2026-01-01", minutes: 25, taskId: "task-a" }], settings: { name: "Backup", dailyGoal: 120, focusMinutes: 25, theme: "light" } };
    const overlong = structuredClone(backup); overlong.projects[0].name = "X".repeat(1001);
    const rejected = await e.request("/data/import-previews", { method: "POST", cookie: reg.cookie, headers: { ...base, "Idempotency-Key": "overlong-preview" }, body: { backup: overlong } });
    assert.equal(rejected.status, 422);
    const preview = await e.request("/data/import-previews", { method: "POST", cookie: reg.cookie, headers: { ...base, "Idempotency-Key": "preview" }, body: { backup } });
    assert.equal(preview.status, 201);
    assert.equal(preview.data.data.items.find(x => x.key === "projects:project-a").classification, "conflict");
    const path = `/data/import-previews/${preview.data.data.id}/commit`;
    const failed = await e.request(path, { method: "POST", cookie: reg.cookie, headers: { ...base, "Idempotency-Key": "failed-import" }, body: { choices: { "projects:project-a": "skip" } } });
    assert.equal(failed.status, 422);
    const afterFailure = await e.request("/sync/snapshot", { cookie: reg.cookie, headers: h });
    assert.equal(afterFailure.data.data.projects.length, 1);
    const applied = await e.request(path, { method: "POST", cookie: reg.cookie, headers: { ...base, "Idempotency-Key": "commit-import" }, body: { choices: { "projects:project-a": "existing" } } });
    assert.equal(applied.status, 200);
    const after = await e.request("/sync/snapshot", { cookie: reg.cookie, headers: h });
    assert.equal(after.data.data.tasks[0].projectId, "project-a");
    assert.equal(after.data.data.sessions[0].taskId, "task-a");
    assert.equal(after.data.data.settings.name, "importuser");
  } finally { await e.dispose(); }
});

test("restoring one demo does not alter another and invalidates its old cursor", async () => {
  const e = await environment();
  try {
    const demo = await e.request("/demo/experiences", { method: "POST", body: {} });
    const [a, b] = demo.data.data.accounts;
    const get = (account) => e.request("/sync/snapshot", { cookie: demo.cookie, headers: { "X-Account-Id": account.id } });
    const beforeA = await get(a), beforeB = await get(b);
    const reset = await e.request("/demo/restore", { method: "POST", cookie: demo.cookie, headers: { "X-Account-Id": a.id, "X-Data-Epoch": beforeA.data.meta.dataEpoch, "Idempotency-Key": "demo-reset" }, body: { expectedDataRevision: beforeA.data.meta.dataRevision } });
    assert.equal(reset.status, 200);
    const afterA = await get(a), afterB = await get(b);
    assert.notEqual(afterA.data.meta.dataEpoch, beforeA.data.meta.dataEpoch);
    assert.deepEqual(afterB.data, beforeB.data);
    const old = await e.request(`/sync/changes?cursor=${encodeURIComponent(beforeA.data.meta.cursor)}`, { cookie: demo.cookie, headers: { "X-Account-Id": a.id } });
    assert.equal(old.status, 409);
  } finally { await e.dispose(); }
});

test("conflict resolution checks both versions and recovery is a new version", async () => {
  const e = await environment();
  try {
    const reg = await e.request("/auth/register", { method: "POST", body: { username: "conflictuser", password: "conflict-password" } });
    const h = { "X-Account-Id": reg.data.data.account.id }, snap = await e.request("/sync/snapshot", { cookie: reg.cookie, headers: h });
    const base = { ...h, "X-Data-Epoch": snap.data.meta.dataEpoch };
    const original = await e.request("/projects", { method: "POST", cookie: reg.cookie, headers: { ...base, "Idempotency-Key": "create" }, body: { id: "p", name: "original", color: "#123456" } });
    const cloud = await e.request("/projects/p", { method: "PATCH", cookie: reg.cookie, headers: { ...base, "Idempotency-Key": "edit", "If-Match": original.etag }, body: { changes: { name: "cloud" } } });
    const conflict = await e.request("/sync/conflicts", { method: "POST", cookie: reg.cookie, headers: { ...base, "Idempotency-Key": "candidate" }, body: { entity: "projects", entityId: "p", candidate: { ...original.data.data, name: "offline" }, clientModifiedAt: "2026-01-01T00:00:00Z" } });
    const c = conflict.data.data, offline = c.candidates.find(x => x.id !== "server");
    const path = `/sync/conflicts/${c.id}/resolve`;
    const stale = await e.request(path, { method: "POST", cookie: reg.cookie, headers: { ...base, "Idempotency-Key": "stale" }, body: { selectedCandidateId: offline.id, baseResourceRevision: 1, baseConflictRevision: c.revision } });
    assert.equal(stale.status, 409);
    const resolved = await e.request(path, { method: "POST", cookie: reg.cookie, headers: { ...base, "Idempotency-Key": "resolve" }, body: { selectedCandidateId: offline.id, baseResourceRevision: cloud.data.data.revision, baseConflictRevision: c.revision } });
    assert.equal(resolved.data.data.name, "offline");
    const recovered = await e.request(`/sync/conflicts/${c.id}/recoveries`, { method: "POST", cookie: reg.cookie, headers: { ...base, "Idempotency-Key": "recover" }, body: { candidateId: "server", baseResourceRevision: resolved.data.data.revision, baseConflictRevision: c.revision + 1 } });
    assert.equal(recovered.status, 200);
    assert.equal(recovered.data.data.name, "cloud");
    assert.ok(recovered.data.data.revision > resolved.data.data.revision);
  } finally { await e.dispose(); }
});

test("resolving an offline pause after cloud completion removes the stale focus record", async () => {
  const e = await environment();
  try {
    const reg = await e.request("/auth/register", { method: "POST", body: { username: "timerconflict", password: "conflict-password" } });
    const h={"X-Account-Id":reg.data.data.account.id}, snap=await e.request("/sync/snapshot",{cookie:reg.cookie,headers:h});
    const base={...h,"X-Data-Epoch":snap.data.meta.dataEpoch};
    const start=await e.request("/focus-timers",{method:"POST",cookie:reg.cookie,headers:{...base,"Idempotency-Key":"start"},body:{id:"t1",sessionId:"s1",durationSeconds:1500,remainingSeconds:1500,deadlineAt:new Date(Date.now()+1500000).toISOString(),timeZone:"Asia/Shanghai"}});
    const done=await e.request("/focus-timers/t1",{method:"PATCH",cookie:reg.cookie,headers:{...base,"Idempotency-Key":"complete","If-Match":start.etag},body:{action:"complete",clientOccurredAt:"2026-11-14T01:00:00Z"}});
    assert.equal(done.status,200);
    const conflict=await e.request("/sync/conflicts",{method:"POST",cookie:reg.cookie,headers:{...base,"Idempotency-Key":"offline"},body:{entity:"timers",entityId:"t1",candidate:{...start.data.data,status:"paused",remainingSeconds:900,deadlineAt:null},clientModifiedAt:"2026-11-14T00:50:00Z"}});
    const c=conflict.data.data,local=c.candidates.find(x=>x.id!=="server");
    const result=await e.request(`/sync/conflicts/${c.id}/resolve`,{method:"POST",cookie:reg.cookie,headers:{...base,"Idempotency-Key":"resolve-timer"},body:{selectedCandidateId:local.id,baseResourceRevision:done.data.data.revision,baseConflictRevision:c.revision}});
    assert.equal(result.status,200);
    assert.equal(result.data.data.status,"paused");
    const current=await e.request("/sync/snapshot",{cookie:reg.cookie,headers:h});
    assert.equal(current.data.data.sessions.length,0);
    assert.equal(current.data.data.timer.id,"t1");
  } finally { await e.dispose(); }
});

test("restoring an older timer cannot displace a newer active round", async () => {
  const e=await environment();
  try {
    const reg=await e.request("/auth/register",{method:"POST",body:{username:"timerrace",password:"conflict-password"}});
    const h={"X-Account-Id":reg.data.data.account.id}, snap=await e.request("/sync/snapshot",{cookie:reg.cookie,headers:h}),base={...h,"X-Data-Epoch":snap.data.meta.dataEpoch};
    const start=await e.request("/focus-timers",{method:"POST",cookie:reg.cookie,headers:{...base,"Idempotency-Key":"start-a"},body:{id:"old",sessionId:"old-session",durationSeconds:1500,remainingSeconds:1500,deadlineAt:new Date(Date.now()+1500000).toISOString()}});
    const done=await e.request("/focus-timers/old",{method:"PATCH",cookie:reg.cookie,headers:{...base,"Idempotency-Key":"finish-a","If-Match":start.etag},body:{action:"complete",clientOccurredAt:"2026-11-14T01:00:00Z"}});
    const conflict=await e.request("/sync/conflicts",{method:"POST",cookie:reg.cookie,headers:{...base,"Idempotency-Key":"conflict-a"},body:{entity:"timers",entityId:"old",candidate:{...start.data.data,status:"paused",remainingSeconds:900,deadlineAt:null}}});
    const newer=await e.request("/focus-timers",{method:"POST",cookie:reg.cookie,headers:{...base,"Idempotency-Key":"start-b"},body:{id:"new",sessionId:"new-session",durationSeconds:1500,remainingSeconds:1500,deadlineAt:new Date(Date.now()+1500000).toISOString()}});
    assert.equal(newer.status,201);
    const c=conflict.data.data,local=c.candidates.find(x=>x.id!=="server");
    const resolution=await e.request(`/sync/conflicts/${c.id}/resolve`,{method:"POST",cookie:reg.cookie,headers:{...base,"Idempotency-Key":"resolve-a"},body:{selectedCandidateId:local.id,baseResourceRevision:done.data.data.revision,baseConflictRevision:c.revision}});
    assert.equal(resolution.status,409);
    const after=await e.request("/sync/snapshot",{cookie:reg.cookie,headers:h});
    assert.equal(after.data.data.timer.id,"new");
    assert.equal(after.data.data.sessions.length,1);
  } finally { await e.dispose(); }
});

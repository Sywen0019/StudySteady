import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../server/app.js";
import { listenForHttp } from "./listen.mjs";

// WP2 退出待处理：仅设备 Cookie 认证、校验 grant 归属、幂等重试且不结束新轮次（FR-LOGOUT-14）。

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
    return { status: response.status, data: text ? JSON.parse(text) : null, cookie: response.headers.get("set-cookie")?.split(";")[0], etag: response.headers.get("etag") };
  }
  async function dispose() { await new Promise((resolve) => server.close(resolve)); instance.close(); }
  return { request, dispose, db: instance.db };
}

const iso = (offsetMs) => new Date(Date.now() + offsetMs).toISOString();
const round = (id, overrides = {}) => ({
  id, sessionId: id, taskId: null, status: "running", durationSeconds: 1500, remainingSeconds: 1500,
  deadlineAt: iso(900000), timeZone: "Asia/Shanghai", createdAt: iso(-60000), ...overrides,
});

async function registered(e, username) {
  const response = await e.request("/auth/register", { method: "POST", body: { username, password: "long-password-logout-op" } });
  assert.equal(response.status, 201);
  const accountId = response.data.data.account.id;
  const snapshot = await e.request("/sync/snapshot", { cookie: response.cookie, headers: { "X-Account-Id": accountId } });
  return { accountId, grantId: response.data.data.grantId, cookie: response.cookie, epoch: snapshot.data.meta.dataEpoch, headers: { "X-Account-Id": accountId, "X-Data-Epoch": snapshot.data.meta.dataEpoch } };
}

async function login(e, username) {
  const response = await e.request("/auth/login", { method: "POST", body: { username, password: "long-password-logout-op" } });
  assert.equal(response.status, 200);
  return { grantId: response.data.data.grantId, cookie: response.cookie };
}

async function startTimer(e, session, id) {
  return e.request("/focus-timers", { method: "POST", cookie: session.cookie, headers: { ...session.headers, "Idempotency-Key": `start-${id}` }, body: round(id) });
}

function sessions(e, accountId) {
  return e.db.prepare("SELECT body FROM records WHERE space_id=? AND entity='sessions' AND deleted=0").all(accountId).map((row) => JSON.parse(row.body));
}

function timerRecord(e, accountId, timerId) {
  const row = e.db.prepare("SELECT body FROM records WHERE space_id=? AND entity='timers' AND id=?").get(accountId, timerId);
  return row ? JSON.parse(row.body) : null;
}

// 模拟另一台设备在线后又失联：活动信号与授权最近在线时间一起做旧。
function ageActivity(e, accountId, seconds) {
  const stamp = new Date(Date.now() - seconds * 1000).toISOString();
  e.db.prepare("UPDATE device_activity SET last_seen=? WHERE user_id=?").run(stamp, accountId);
  e.db.prepare("UPDATE grants SET last_seen=? WHERE user_id=? AND revoked_at IS NULL").run(stamp, accountId);
}

// 其它设备推进同一轮的版本，让首次退出保存的 baseRevision 过期。
async function pauseTimer(e, session, headers, timerId, remaining, key) {
  const detail = await e.request(`/focus-timers/${encodeURIComponent(timerId)}`, { cookie: session.cookie, headers });
  const paused = await e.request(`/focus-timers/${encodeURIComponent(timerId)}`, {
    method: "PATCH", cookie: session.cookie,
    headers: { ...headers, "Idempotency-Key": key, "If-Match": detail.etag },
    body: { action: "pause", remainingSeconds: remaining, clientOccurredAt: iso(0) },
  });
  assert.equal(paused.status, 200);
  return paused;
}

test("未决退出结果只凭设备 Cookie 查询，并校验 grant 属于该设备", async () => {
  const e = await environment();
  try {
    const a = await registered(e, "logout_op_owner");
    const b = await login(e, "logout_op_owner");
    const started = await startTimer(e, a, "logout-op-timer");
    assert.equal(started.status, 201);

    const logoutA = await e.request("/auth/logout", {
      method: "POST", cookie: a.cookie,
      body: { grantId: a.grantId, timerId: "logout-op-timer", baseRevision: started.data.data.revision, clientOccurredAt: iso(-90_000) },
    });
    assert.equal(logoutA.status, 200);
    assert.equal(logoutA.data.data.timerOutcome, "pending", "过旧的关闭时刻无法判定，保持待确认");
    assert.equal(logoutA.data.data.timerId, "logout-op-timer", "待确认必须带目标计时编号");
    assert.equal(logoutA.data.data.revoked, true);

    // 撤销授权不阻止查询；也不需要 X-Account-Id。
    const queried = await e.request(`/auth/logout-operations/${a.grantId}`, { cookie: a.cookie });
    assert.equal(queried.status, 200);
    assert.equal(queried.data.data.grantId, a.grantId);
    assert.equal(queried.data.data.revoked, true);
    assert.equal(queried.data.data.timerOutcome, "pending");
    assert.equal(queried.data.data.timerId, "logout-op-timer");

    assert.equal((await e.request(`/auth/logout-operations/${a.grantId}`)).status, 401, "没有设备 Cookie 时拒绝");
    assert.equal((await e.request(`/auth/logout-operations/${a.grantId}`, { cookie: b.cookie })).status, 404, "其它设备不能读取该授权");
    assert.equal((await e.request(`/auth/logout-operations/${a.grantId}/retry`, { method: "POST", cookie: b.cookie })).status, 404, "其它设备不能重试该授权");

    // 还没有退出记录的授权：返回待处理兜底，不冒充已完成。
    const fallback = await e.request(`/auth/logout-operations/${b.grantId}`, { cookie: b.cookie });
    assert.equal(fallback.status, 200);
    assert.equal(fallback.data.data.grantId, b.grantId);
    assert.equal(fallback.data.data.revoked, false);
    assert.equal(fallback.data.data.timerOutcome, "pending");
    assert.equal(fallback.data.data.pending, true);
    assert.equal(fallback.data.data.timerId, "logout-op-timer", "兜底结果指向当前活动轮次");

    // 设备 B 的授权不受 A 退出的影响。
    assert.equal((await e.request("/auth/me", { cookie: b.cookie, headers: { "X-Account-Id": a.accountId } })).status, 200);
    assert.equal((await e.request("/auth/me", { cookie: a.cookie, headers: { "X-Account-Id": a.accountId } })).status, 403, "已退出设备的授权必须被撤销");
  } finally {
    await e.dispose();
  }
});

test("重试按原关闭时刻结算一次，重复重试返回同一结果", async () => {
  const e = await environment();
  try {
    const a = await registered(e, "logout_op_retry");
    const started = await startTimer(e, a, "retry-timer");
    assert.equal(started.status, 201);
    const occurredAt = iso(-90_000);

    const logout = await e.request("/auth/logout", {
      method: "POST", cookie: a.cookie,
      body: { grantId: a.grantId, timerId: "retry-timer", baseRevision: started.data.data.revision, clientOccurredAt: occurredAt, dataEpoch: a.epoch },
    });
    assert.equal(logout.data.data.timerOutcome, "pending");
    assert.equal(sessions(e, a.accountId).length, 0, "未决退出不能提前记账");

    const retried = await e.request(`/auth/logout-operations/${a.grantId}/retry`, { method: "POST", cookie: a.cookie });
    assert.equal(retried.status, 200);
    assert.equal(retried.data.data.timerOutcome, "ended");
    assert.equal(retried.data.data.timerId, "retry-timer");

    const recorded = sessions(e, a.accountId);
    assert.equal(recorded.length, 1, "重试只写一条专注记录");
    assert.ok(recorded[0].minutes > 8 && recorded[0].minutes < 9, "按原关闭时刻结算实际专注时长");
    const timer = e.db.prepare("SELECT body FROM records WHERE space_id=? AND entity='timers' AND id=?").get(a.accountId, "retry-timer");
    const timerBody = JSON.parse(timer.body);
    assert.equal(timerBody.status, "ended");
    assert.equal(timerBody.endedAt, occurredAt, "不能用重试时刻冒充关闭时刻");
    assert.equal(timerBody.deadlineAt, null);

    const repeated = await e.request(`/auth/logout-operations/${a.grantId}/retry`, { method: "POST", cookie: a.cookie });
    assert.equal(repeated.status, 200);
    assert.deepEqual(repeated.data, retried.data, "重复重试必须幂等");
    assert.equal(sessions(e, a.accountId).length, 1);

    const queried = await e.request(`/auth/logout-operations/${a.grantId}`, { cookie: a.cookie });
    assert.deepEqual(queried.data.data, retried.data.data, "查询返回已存结果");
  } finally {
    await e.dispose();
  }
});

test("重试不结束之后开启的新轮次", async () => {
  const e = await environment();
  try {
    const a = await registered(e, "logout_op_new_round");
    const b = await login(e, "logout_op_new_round");
    const started = await startTimer(e, a, "old-timer");
    assert.equal(started.status, 201);

    const logout = await e.request("/auth/logout", {
      method: "POST", cookie: a.cookie,
      body: { grantId: a.grantId, timerId: "old-timer", baseRevision: started.data.data.revision, clientOccurredAt: iso(-120_000) },
    });
    assert.equal(logout.data.data.timerOutcome, "pending");

    // 另一台设备结束旧轮次并开启新一轮。
    const detail = await e.request("/focus-timers/old-timer", { cookie: b.cookie, headers: { "X-Account-Id": a.accountId } });
    const finished = await e.request("/focus-timers/old-timer", {
      method: "PATCH", cookie: b.cookie,
      headers: { ...a.headers, "Idempotency-Key": "finish-old-timer", "If-Match": detail.etag },
      body: { action: "complete" },
    });
    assert.equal(finished.status, 200);
    const second = await startTimer(e, { cookie: b.cookie, headers: a.headers }, "new-timer");
    assert.equal(second.status, 201);
    const secondRevision = second.data.data.revision;
    assert.equal(sessions(e, a.accountId).length, 1);

    const retried = await e.request(`/auth/logout-operations/${a.grantId}/retry`, { method: "POST", cookie: a.cookie });
    assert.equal(retried.status, 200);
    assert.equal(retried.data.data.timerOutcome, "none", "目标轮次已终态时不再处理计时");
    assert.equal(retried.data.data.timerId, "old-timer");
    assert.equal(retried.data.data.activeTimerId, "new-timer");
    assert.equal(retried.data.data.changed, true);

    const timer = e.db.prepare("SELECT body FROM records WHERE space_id=? AND entity='timers' AND id=?").get(a.accountId, "new-timer");
    const timerBody = JSON.parse(timer.body);
    assert.equal(timerBody.status, "running", "重试绝不能结束新轮次");
    assert.equal(timerBody.revision, secondRevision);
    assert.equal(sessions(e, a.accountId).length, 1, "不结束新轮次也不新增记录");

    const repeated = await e.request(`/auth/logout-operations/${a.grantId}/retry`, { method: "POST", cookie: a.cookie });
    assert.equal(repeated.status, 200);
    assert.deepEqual(repeated.data, retried.data);
    assert.equal(sessions(e, a.accountId).length, 1);

    // 计时待处理不会阻止授权撤销，也不会让 B 失效。
    assert.equal((await e.request("/auth/me", { cookie: a.cookie, headers: { "X-Account-Id": a.accountId } })).status, 403);
    assert.equal((await e.request("/auth/me", { cookie: b.cookie, headers: { "X-Account-Id": a.accountId } })).status, 200);
  } finally {
    await e.dispose();
  }
});

test("版本已变化的同一轮重试仍能结算：其它设备活跃时为 continued", async () => {
  const e = await environment();
  try {
    const a = await registered(e, "logout_op_stale_continued");
    const b = await login(e, "logout_op_stale_continued");
    const started = await startTimer(e, a, "stale-continued-timer");
    assert.equal(started.status, 201);
    const firstRevision = started.data.data.revision;

    // 首次退出因关闭时刻过旧返回 pending；服务器保存了带 baseRevision 的原始请求。
    const logout = await e.request("/auth/logout", {
      method: "POST", cookie: a.cookie,
      body: { grantId: a.grantId, timerId: "stale-continued-timer", baseRevision: firstRevision, clientOccurredAt: iso(-120_000), dataEpoch: a.epoch },
    });
    assert.equal(logout.data.data.timerOutcome, "pending");

    // 另一台设备推进同一轮的版本：重试时 baseRevision 已经不相等。
    const paused = await pauseTimer(e, b, a.headers, "stale-continued-timer", 1200, "stale-continued-pause");
    const changedRevision = paused.data.data.revision;
    assert.ok(changedRevision > firstRevision, "本轮版本确实已变化");

    const retried = await e.request(`/auth/logout-operations/${a.grantId}/retry`, { method: "POST", cookie: a.cookie });
    assert.equal(retried.status, 200);
    assert.equal(retried.data.data.timerOutcome, "continued", "版本过期不得让退出重试永久 pending");
    assert.equal(retried.data.data.timerId, "stale-continued-timer");
    assert.equal(retried.data.data.revoked, true);

    // 另一台设备仍在同轮专注：既不结束计时，也不提前记账。
    const timer = timerRecord(e, a.accountId, "stale-continued-timer");
    assert.equal(timer.status, "paused");
    assert.equal(timer.remainingSeconds, 1200);
    assert.equal(timer.revision, changedRevision);
    assert.equal(sessions(e, a.accountId).length, 0, "continued 不得新增专注记录");

    const repeated = await e.request(`/auth/logout-operations/${a.grantId}/retry`, { method: "POST", cookie: a.cookie });
    assert.equal(repeated.status, 200);
    assert.deepEqual(repeated.data, retried.data, "重复重试必须返回同一结果");
    assert.equal(sessions(e, a.accountId).length, 0);
  } finally {
    await e.dispose();
  }
});

test("版本已变化的同一轮重试仍能结算：没有其它设备活跃时按原关闭时刻 ended", async () => {
  const e = await environment();
  try {
    const a = await registered(e, "logout_op_stale_ended");
    const b = await login(e, "logout_op_stale_ended");
    const started = await startTimer(e, a, "stale-ended-timer");
    assert.equal(started.status, 201);
    const occurredAt = iso(-90_000);

    const logout = await e.request("/auth/logout", {
      method: "POST", cookie: a.cookie,
      body: { grantId: a.grantId, timerId: "stale-ended-timer", baseRevision: started.data.data.revision, clientOccurredAt: occurredAt, dataEpoch: a.epoch },
    });
    assert.equal(logout.data.data.timerOutcome, "pending");

    // 另一台设备把本轮暂停到 1200 秒并推进版本，随后也失联：没有其它在线设备。
    const paused = await pauseTimer(e, b, a.headers, "stale-ended-timer", 1200, "stale-ended-pause");
    const changedRevision = paused.data.data.revision;
    ageActivity(e, a.accountId, 61);

    const retried = await e.request(`/auth/logout-operations/${a.grantId}/retry`, { method: "POST", cookie: a.cookie });
    assert.equal(retried.status, 200);
    assert.equal(retried.data.data.timerOutcome, "ended", "版本过期不得让退出重试永久 pending");
    assert.equal(retried.data.data.timerId, "stale-ended-timer");

    const timer = timerRecord(e, a.accountId, "stale-ended-timer");
    assert.equal(timer.status, "ended");
    assert.equal(timer.remainingSeconds, 1200, "暂停轮次按保存的剩余时长结算");
    assert.equal(timer.deadlineAt, null);
    assert.equal(timer.endedAt, occurredAt, "不能用重试时刻冒充关闭时刻");
    const recorded = sessions(e, a.accountId);
    assert.equal(recorded.length, 1, "结算只写一条专注记录");
    assert.equal(recorded[0].id, "stale-ended-timer");
    assert.equal(recorded[0].minutes, 5, "按原关闭时刻与本轮剩余时长记账");
    assert.equal(timerRecord(e, a.accountId, "stale-ended-timer").revision, changedRevision + 1);

    // 结算完成后另一台设备开新轮：重复重试返回已存结果，绝不结束新轮次。
    const fresh = await e.request("/focus-timers", {
      method: "POST", cookie: b.cookie,
      headers: { ...a.headers, "Idempotency-Key": "stale-ended-new-round" },
      body: round("stale-ended-new-timer"),
    });
    assert.equal(fresh.status, 201);
    const freshRevision = fresh.data.data.revision;
    const repeated = await e.request(`/auth/logout-operations/${a.grantId}/retry`, { method: "POST", cookie: a.cookie });
    assert.equal(repeated.status, 200);
    assert.deepEqual(repeated.data, retried.data, "已结算的退出不再重新处理计时");
    const freshTimer = timerRecord(e, a.accountId, "stale-ended-new-timer");
    assert.equal(freshTimer.status, "running", "重试绝不能结束后来新开的轮次");
    assert.equal(freshTimer.revision, freshRevision);
    assert.equal(sessions(e, a.accountId).length, 1, "不结束新轮次也不新增记录");
  } finally {
    await e.dispose();
  }
});

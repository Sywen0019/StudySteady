import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../server/app.js";
import { listenForHttp } from "./listen.mjs";

// WP2 连接状态：live / pending / none 判定、心跳刷新、关闭上报与 60 秒窗口。
// pending 只是连接状态：读接口与心跳都不得自动结束计时或写专注记录（FR-TIMER-15~18、D-23）。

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

async function account(e, username) {
  const registered = await e.request("/auth/register", { method: "POST", body: { username, password: "long-password-connection" } });
  assert.equal(registered.status, 201);
  const accountId = registered.data.data.account.id;
  const snapshot = await e.request("/sync/snapshot", { cookie: registered.cookie, headers: { "X-Account-Id": accountId } });
  assert.equal(snapshot.status, 200);
  const epoch = snapshot.data.meta.dataEpoch;
  return { accountId, cookie: registered.cookie, epoch, headers: { "X-Account-Id": accountId, "X-Data-Epoch": epoch } };
}

const round = (id, overrides = {}) => ({
  id, sessionId: id, taskId: null, status: "running", durationSeconds: 1500, remainingSeconds: 1500,
  deadlineAt: iso(900000), timeZone: "Asia/Shanghai", createdAt: iso(-60000), ...overrides,
});

async function startTimer(e, session, value, key = `start-${value.id}`) {
  return e.request("/focus-timers", { method: "POST", cookie: session.cookie, headers: { ...session.headers, "Idempotency-Key": key }, body: value });
}

function reconcile(e, session, sessionId, observed, key) {
  return e.request(`/focus-timers/${encodeURIComponent(sessionId)}/reconciliations`, {
    method: "POST", cookie: session.cookie,
    headers: { ...session.headers, "Idempotency-Key": key },
    body: { sessionId, observed, deviceId: "web" },
  });
}

function timerRevision(e, accountId, timerId) {
  return e.db.prepare("SELECT revision FROM records WHERE space_id=? AND entity='timers' AND id=?").get(accountId, timerId).revision;
}

function ageActivity(e, accountId, seconds) {
  const stamp = new Date(Date.now() - seconds * 1000).toISOString();
  e.db.prepare("UPDATE device_activity SET last_seen=? WHERE user_id=?").run(stamp, accountId);
  e.db.prepare("UPDATE grants SET last_seen=? WHERE user_id=? AND revoked_at IS NULL").run(stamp, accountId);
}

function sessionCount(e, accountId) {
  return e.db.prepare("SELECT COUNT(*) AS count FROM records WHERE space_id=? AND entity='sessions' AND deleted=0").get(accountId).count;
}

test("window.__studysteadyLifecycle 暴露 show / hide / quit 契约", async () => {
  const { createAppLifecycle } = await import("../src/composables/useAppLifecycle.js");
  const calls = [];
  const timer = {
    resumeHeartbeat: () => calls.push("resume"),
    heartbeatNow: () => calls.push("heartbeat"),
    reconcileNow: () => calls.push("reconcile"),
    pauseHeartbeat: () => calls.push("pause"),
    reportDeparture: (reason) => calls.push(`depart:${reason}`),
  };
  const target = {};
  const lifecycle = createAppLifecycle({ timer, target });
  assert.equal(typeof target.__studysteadyLifecycle, "function");
  assert.deepEqual(target.__studysteadyLifecycle.kinds, ["show", "hide", "quit"]);

  assert.equal(target.__studysteadyLifecycle("show"), true);
  assert.deepEqual(calls, ["resume", "heartbeat", "reconcile"]);
  calls.length = 0;

  assert.equal(target.__studysteadyLifecycle("hide"), true);
  assert.deepEqual(calls, ["pause"], "hide 只停心跳，不结束计时、不上报关闭");
  calls.length = 0;

  assert.equal(target.__studysteadyLifecycle("quit"), true);
  assert.deepEqual(calls, ["depart:app-close"], "quit 上报明确的 app-close");
  assert.equal(target.__studysteadyLifecycle("pause"), false, "未知 kind 返回 false");
  assert.deepEqual(calls, ["depart:app-close"]);
  lifecycle.dispose();
  assert.equal(target.__studysteadyLifecycle, undefined);
});

test("连接状态按 60 秒窗口判定，pending 不会自动结束计时或写记录", async () => {
  const e = await environment();
  try {
    const s = await account(e, "connection_states");

    const idle = await e.request("/focus-timers/current", { cookie: s.cookie, headers: { "X-Account-Id": s.accountId } });
    assert.equal(idle.status, 200);
    assert.equal(idle.data.data, null);
    assert.equal(idle.data.meta.connection.state, "none", "没有活动轮次时为 none");
    assert.equal(idle.data.meta.connection.windowSeconds, 60);
    assert.equal(typeof idle.data.meta.connection.lastSeenAt, "string");

    const started = await startTimer(e, s, round("connection-timer"));
    assert.equal(started.status, 201);

    const live = await e.request("/focus-timers/current", { cookie: s.cookie, headers: { "X-Account-Id": s.accountId } });
    assert.equal(live.data.data.id, "connection-timer");
    assert.equal(live.data.meta.connection.state, "live");
    assert.equal(live.data.meta.connection.activeDevices, 1);
    const detail = await e.request("/focus-timers/connection-timer", { cookie: s.cookie, headers: { "X-Account-Id": s.accountId } });
    assert.equal(detail.data.meta.connection.state, "live", "单轮详情也返回连接状态");

    // 61 秒前的心跳不算在线；恰好 59 秒仍算在线（窗口边界）。
    ageActivity(e, s.accountId, 61);
    const pending = await e.request("/focus-timers/current", { cookie: s.cookie, headers: { "X-Account-Id": s.accountId } });
    assert.equal(pending.data.meta.connection.state, "pending");
    assert.equal(pending.data.meta.connection.activeDevices, 0);
    assert.equal(pending.data.data.status, "running", "pending 不暂停计时");
    assert.equal(sessionCount(e, s.accountId), 0, "pending 不写专注记录");

    ageActivity(e, s.accountId, 59);
    const boundary = await e.request("/focus-timers/current", { cookie: s.cookie, headers: { "X-Account-Id": s.accountId } });
    assert.equal(boundary.data.meta.connection.state, "live", "59 秒仍在 60 秒窗口内");
    assert.equal(boundary.data.meta.connection.activeDevices, 1);

    // 反复读取 pending 状态不得推进计时版本，也不得产生结束记录。
    ageActivity(e, s.accountId, 600);
    const revisionBefore = e.db.prepare("SELECT revision FROM records WHERE space_id=? AND entity='timers' AND id=?").get(s.accountId, "connection-timer").revision;
    for (let i = 0; i < 3; i++) {
      const repeated = await e.request("/focus-timers/current", { cookie: s.cookie, headers: { "X-Account-Id": s.accountId } });
      assert.equal(repeated.data.meta.connection.state, "pending");
      assert.equal(repeated.data.data.status, "running");
    }
    const detailPending = await e.request("/focus-timers/connection-timer", { cookie: s.cookie, headers: { "X-Account-Id": s.accountId } });
    assert.equal(detailPending.data.meta.connection.state, "pending");
    assert.equal(detailPending.data.data.status, "running");
    const revisionAfter = e.db.prepare("SELECT revision FROM records WHERE space_id=? AND entity='timers' AND id=?").get(s.accountId, "connection-timer").revision;
    assert.equal(revisionAfter, revisionBefore, "读取 pending 不得改写计时");
    assert.equal(sessionCount(e, s.accountId), 0);
  } finally {
    await e.dispose();
  }
});

test("心跳刷新授权与设备活动，返回连接状态并校验代次", async () => {
  const e = await environment();
  try {
    const s = await account(e, "connection_heartbeat");
    const started = await startTimer(e, s, round("heartbeat-timer"));
    assert.equal(started.status, 201);
    ageActivity(e, s.accountId, 600);

    const beat = await e.request("/focus-timers/heartbeat-timer/heartbeats", { method: "POST", cookie: s.cookie, headers: { "X-Account-Id": s.accountId } });
    assert.equal(beat.status, 200);
    assert.equal(beat.data.data.timerId, "heartbeat-timer");
    assert.equal(beat.data.data.timer.status, "running");
    assert.equal(beat.data.data.connection.state, "live");
    assert.equal(beat.data.data.connection.activeDevices, 1);

    const activity = e.db.prepare("SELECT last_seen FROM device_activity WHERE user_id=?").get(s.accountId);
    assert.ok(Date.parse(activity.last_seen) > Date.now() - 5000, "心跳刷新 device_activity");
    const grant = e.db.prepare("SELECT last_seen FROM grants WHERE user_id=? AND revoked_at IS NULL").get(s.accountId);
    assert.ok(Date.parse(grant.last_seen) > Date.now() - 5000, "心跳刷新 grants.last_seen");

    const current = await e.request("/focus-timers/current", { cookie: s.cookie, headers: { "X-Account-Id": s.accountId } });
    assert.equal(current.data.meta.connection.state, "live");

    // 心跳不能改写计时状态。
    assert.equal(current.data.data.remainingSeconds, 1500);
    assert.equal(current.data.data.revision, started.data.data.revision);

    assert.equal((await e.request("/focus-timers/missing-timer/heartbeats", { method: "POST", cookie: s.cookie, headers: { "X-Account-Id": s.accountId } })).status, 404);
    const staleEpoch = await e.request("/focus-timers/heartbeat-timer/heartbeats", { method: "POST", cookie: s.cookie, headers: { "X-Account-Id": s.accountId, "X-Data-Epoch": "epoch-stale" } });
    assert.equal(staleEpoch.status, 410);
    assert.equal(staleEpoch.data.code, "DATA_EPOCH_MISMATCH");
  } finally {
    await e.dispose();
  }
});

test("关闭上报接受合法原因、缺少活动行也能处理且只记账一次", async () => {
  const e = await environment();
  try {
    const s = await account(e, "connection_departure");
    const first = await startTimer(e, s, round("departure-one"));
    assert.equal(first.status, 201);

    const invalid = await e.request("/focus-timers/departure-one/device-departures", {
      method: "POST", cookie: s.cookie,
      headers: { ...s.headers, "Idempotency-Key": "departure-invalid" },
      body: { reason: "power-off", baseRevision: first.data.data.revision, clientOccurredAt: iso(0) },
    });
    assert.equal(invalid.status, 422);
    assert.equal(invalid.data.code, "VALIDATION_FAILED");
    assert.equal(sessionCount(e, s.accountId), 0, "非法原因不得产生记录");

    const ended = await e.request("/focus-timers/departure-one/device-departures", {
      method: "POST", cookie: s.cookie,
      headers: { ...s.headers, "Idempotency-Key": "departure-app-close" },
      body: { reason: "app-close", baseRevision: first.data.data.revision, clientOccurredAt: iso(0) },
    });
    assert.equal(ended.status, 200);
    assert.equal(ended.data.data.timerOutcome, "ended");
    assert.equal(ended.data.data.connection.state, "none", "最后一台设备关闭后没有活动信号");
    assert.equal(sessionCount(e, s.accountId), 1);
    const timer = e.db.prepare("SELECT body FROM records WHERE space_id=? AND entity='timers' AND id=?").get(s.accountId, "departure-one");
    assert.equal(JSON.parse(timer.body).status, "ended");
    assert.equal(e.db.prepare("SELECT COUNT(*) AS count FROM device_activity WHERE user_id=?").get(s.accountId).count, 0, "只移除本设备活动");

    const repeated = await e.request("/focus-timers/departure-one/device-departures", {
      method: "POST", cookie: s.cookie,
      headers: { ...s.headers, "Idempotency-Key": "departure-again" },
      body: { reason: "unknown", baseRevision: first.data.data.revision, clientOccurredAt: iso(0) },
    });
    assert.equal(repeated.status, 200);
    assert.equal(repeated.data.data.timerOutcome, "none");
    assert.equal(sessionCount(e, s.accountId), 1, "重复关闭通知只记账一次");

    // 没有 device_activity 行时也必须正常处理（例如缓存清理或较早版本升级后）。
    const second = await startTimer(e, s, round("departure-two"), "start-two");
    assert.equal(second.status, 201);
    e.db.prepare("DELETE FROM device_activity WHERE user_id=?").run(s.accountId);
    const withoutActivity = await e.request("/focus-timers/departure-two/device-departures", {
      method: "POST", cookie: s.cookie,
      headers: { ...s.headers, "Idempotency-Key": "departure-no-activity" },
      body: { reason: "logout", baseRevision: second.data.data.revision, clientOccurredAt: iso(0) },
    });
    assert.equal(withoutActivity.status, 200);
    assert.equal(withoutActivity.data.data.timerOutcome, "ended");
    assert.equal(sessionCount(e, s.accountId), 2);
  } finally {
    await e.dispose();
  }
});

test("重连核对四种结果：不重复记账、不覆盖服务器状态", async () => {
  const e = await environment();
  try {
    const s = await account(e, "connection_reconcile");
    // 运行中的权威剩余时长由 deadlineAt 推算：让截止时间与 remainingSeconds=1500 的语义一致，
    // 这样 “差 3 秒 → in_sync、差 300 秒 → needs_decision” 仍然只验证容差本身。
    const started = await startTimer(e, s, round("reconcile-timer", { deadlineAt: iso(1_500_000) }));
    assert.equal(started.status, 201);
    const revision = started.data.data.revision;

    const reconcile = (sessionId, observed, key, epoch = s.epoch) => e.request(`/focus-timers/${encodeURIComponent(sessionId)}/reconciliations`, {
      method: "POST", cookie: s.cookie,
      headers: { ...s.headers, "X-Data-Epoch": epoch, "Idempotency-Key": key },
      body: { sessionId, observed, deviceId: "web" },
    });

    // 两边都活动且剩余时长差在 5 秒内：in_sync，不写任何计时数据。
    const inSync = await reconcile("reconcile-timer", { status: "running", remainingSeconds: 1497, occurredAt: iso(0) }, "reconcile-in-sync");
    assert.equal(inSync.status, 200);
    assert.equal(inSync.data.data.outcome, "in_sync");
    assert.equal(inSync.data.data.timer.revision, revision);
    assert.equal(sessionCount(e, s.accountId), 0);

    // 差超过 5 秒：needs_decision，绝不覆盖服务器状态。
    const undecided = await reconcile("reconcile-timer", { status: "running", remainingSeconds: 1200, occurredAt: iso(0) }, "reconcile-needs-decision");
    assert.equal(undecided.status, 200);
    assert.equal(undecided.data.data.outcome, "needs_decision");
    assert.equal(undecided.data.data.timer.remainingSeconds, 1500);
    assert.equal(sessionCount(e, s.accountId), 0);

    // 服务器活动 + 本机终态：applied，按本机关闭时刻结算一次。
    const occurredAt = iso(-30000);
    const applied = await reconcile("reconcile-timer", { status: "ended", remainingSeconds: 1200, occurredAt, endedAt: occurredAt }, "reconcile-applied");
    assert.equal(applied.status, 200);
    assert.equal(applied.data.data.outcome, "applied");
    assert.equal(applied.data.data.timer.status, "ended");
    assert.equal(applied.data.data.timer.endedAt, occurredAt);
    assert.equal(applied.data.data.session.minutes, 5);
    assert.equal(sessionCount(e, s.accountId), 1);

    // 服务器已终态：server_finished，即使换新操作编号也不再记账。
    const serverFinished = await reconcile("reconcile-timer", { status: "completed", remainingSeconds: 0, occurredAt: iso(0) }, "reconcile-server-finished");
    assert.equal(serverFinished.status, 200);
    assert.equal(serverFinished.data.data.outcome, "server_finished");
    assert.equal(serverFinished.data.data.timer.status, "ended");
    assert.equal(serverFinished.data.data.session.id, "reconcile-timer");
    assert.equal(sessionCount(e, s.accountId), 1);
    assert.equal(e.db.prepare("SELECT revision FROM records WHERE space_id=? AND entity='timers' AND id=?").get(s.accountId, "reconcile-timer").revision, revision + 1, "终态分支不进步版本");

    assert.equal((await reconcile("missing-session", { status: "running", remainingSeconds: 10, occurredAt: iso(0) }, "reconcile-missing")).status, 404);
    const missing = await reconcile("missing-session", { status: "running", remainingSeconds: 10, occurredAt: iso(0) }, "reconcile-missing-2");
    assert.equal(missing.data.code, "TIMER_NOT_FOUND");
    assert.equal((await reconcile("reconcile-timer", { status: "flying", remainingSeconds: 10, occurredAt: iso(0) }, "reconcile-invalid")).status, 422);
    const stale = await reconcile("reconcile-timer", { status: "running", remainingSeconds: 10, occurredAt: iso(0) }, "reconcile-stale", "epoch-stale");
    assert.equal(stale.status, 409);
  } finally {
    await e.dispose();
  }
});

test("断网超过 60 秒后按 deadlineAt 核对为 in_sync，重复核对不重复记账", async () => {
  const e = await environment();
  try {
    const s = await account(e, "connection_reconcile_offline");
    // 模拟断网 62 秒：服务器快照仍是创建时的 1500 秒，但按 deadlineAt 只剩约 1438 秒。
    const deadlineAt = new Date(Date.now() + 1438 * 1000).toISOString();
    const started = await startTimer(e, s, round("offline-timer", { deadlineAt }));
    assert.equal(started.status, 201);
    const revision = started.data.data.revision;

    // 断网期间没有任何新活动信号，连接状态为 pending；但计时快照与版本都不变。
    ageActivity(e, s.accountId, 62);
    const pending = await e.request("/focus-timers/offline-timer", { cookie: s.cookie, headers: { "X-Account-Id": s.accountId } });
    assert.equal(pending.data.meta.connection.state, "pending");
    assert.equal(pending.data.data.status, "running");
    assert.equal(pending.data.data.remainingSeconds, 1500, "服务器记录里的剩余时长仍是创建时的快照");

    // 恢复联网的心跳只恢复在线证据，不改写计时。
    const beat = await e.request("/focus-timers/offline-timer/heartbeats", { method: "POST", cookie: s.cookie, headers: { "X-Account-Id": s.accountId } });
    assert.equal(beat.status, 200);
    assert.equal(beat.data.data.connection.state, "live");
    assert.equal(beat.data.data.timer.remainingSeconds, 1500, "心跳不得按最后在线时刻改写剩余时长");

    // 客户端按 deadlineAt 观测到的剩余时长与服务器按 deadlineAt 推算的一致：必须是 in_sync。
    const observed = () => ({ status: "running", remainingSeconds: Math.max(0, Math.ceil((Date.parse(deadlineAt) - Date.now()) / 1000)), occurredAt: iso(0) });
    const first = await reconcile(e, s, "offline-timer", observed(), "reconcile-offline-1");
    assert.equal(first.status, 200);
    assert.equal(first.data.data.outcome, "in_sync", "断网 60 秒后不该因为快照过期而判 needs_decision");
    assert.equal(first.data.data.timer.remainingSeconds, 1500, "核对不覆盖服务器计时快照");

    // 两次核对之间时间自然流逝：仍是 in_sync，且不会反复记账或推进版本。
    for (let i = 2; i <= 4; i++) {
      const again = await reconcile(e, s, "offline-timer", observed(), `reconcile-offline-${i}`);
      assert.equal(again.status, 200);
      assert.equal(again.data.data.outcome, "in_sync", `第 ${i} 次核对仍应为 in_sync`);
      assert.equal(again.data.data.timer.revision, revision);
    }
    assert.equal(sessionCount(e, s.accountId), 0, "重复核对不得写专注记录");
    assert.equal(timerRevision(e, s.accountId, "offline-timer"), revision, "重复核对不得推进计时版本");
    const detail = await e.request("/focus-timers/offline-timer", { cookie: s.cookie, headers: { "X-Account-Id": s.accountId } });
    assert.equal(detail.data.data.status, "running");
    assert.equal(detail.data.data.remainingSeconds, 1500);
  } finally {
    await e.dispose();
  }
});

test("暂停中的计时仍按保存的剩余时长比较，差值超 5 秒才需要确认", async () => {
  const e = await environment();
  try {
    const s = await account(e, "connection_reconcile_paused");
    const started = await startTimer(e, s, round("paused-timer", { status: "paused", remainingSeconds: 1200, deadlineAt: null }));
    assert.equal(started.status, 201);
    assert.equal(started.data.data.status, "paused");
    assert.equal(started.data.data.remainingSeconds, 1200);
    const revision = started.data.data.revision;

    // 暂停计时没有推进中的 deadlineAt，只比较保存的 remainingSeconds。
    const near = await reconcile(e, s, "paused-timer", { status: "paused", remainingSeconds: 1197, occurredAt: iso(0) }, "reconcile-paused-near");
    assert.equal(near.status, 200);
    assert.equal(near.data.data.outcome, "in_sync");
    assert.equal(near.data.data.timer.remainingSeconds, 1200);

    const far = await reconcile(e, s, "paused-timer", { status: "paused", remainingSeconds: 1180, occurredAt: iso(0) }, "reconcile-paused-far");
    assert.equal(far.status, 200);
    assert.equal(far.data.data.outcome, "needs_decision");
    assert.equal(far.data.data.timer.status, "paused", "needs_decision 不得改写暂停状态");
    assert.equal(far.data.data.timer.remainingSeconds, 1200);
    assert.equal(sessionCount(e, s.accountId), 0, "暂停核对不得写专注记录");
    assert.equal(timerRevision(e, s.accountId, "paused-timer"), revision, "暂停核对不得推进计时版本");
  } finally {
    await e.dispose();
  }
});

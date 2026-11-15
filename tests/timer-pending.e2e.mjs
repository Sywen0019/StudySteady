import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import express from "express";
import { resolve } from "node:path";
import { createApp } from "../server/app.js";
import { listenForHttp } from "./listen.mjs";

// WP2 浏览器级端到端验证：重连结算、待确认连接（pending）、退出待处理重试。
// 断言直接读 IndexedDB 与 /api/v1，不只相信界面文案。
// 说明：同一账号有多台设备在线时，任一台的活动信号都会让连接保持 live，
// 因此待确认场景需要两台设备同时离线，60 秒窗口过后才会变成 pending。
// 单步等待（含 65 秒窗口）统一给 90000ms，避免并行机器上偶发超时。

const backend = createApp({ dbPath: ":memory:", mailer: { async sendMail() {} } });
backend.app.use(express.static(resolve("dist")));
backend.app.use((req, res) => res.sendFile(resolve("dist/index.html")));
const server = await listenForHttp(backend.app);
const origin = "http://127.0.0.1:" + server.address().port;
const browser = await chromium.launch({ headless: true });
const PASSWORD = "secure-password-123";
const LONG = 90000;
const report = { scenarios: [] };

async function signIn(page, username, register) {
  await page.goto(origin);
  await page.getByRole("button", { name: "账号与学习空间" }).click();
  const modal = page.getByRole("dialog", { name: "账号与学习空间" });
  await modal.getByRole("button", { name: register ? "注册" : "登录", exact: true }).click();
  await modal.getByLabel("用户名").fill(username);
  await modal.getByLabel("密码", { exact: true }).fill(PASSWORD);
  await modal.getByRole("button", { name: register ? "注册并登录" : "登录", exact: true }).click();
  await modal.getByText("已同步", { exact: false }).first().waitFor({ timeout: 30000 });
  await modal.getByRole("button", { name: "关闭弹窗" }).click();
}

async function cookieHeader(context) {
  return (await context.cookies()).map((cookie) => cookie.name + "=" + cookie.value).join("; ");
}

async function request(cookie, accountId, path, options = {}) {
  const response = await fetch(origin + "/api/v1" + path, {
    method: options.method || "GET",
    headers: {
      Cookie: cookie,
      ...(accountId ? { "X-Account-Id": accountId } : {}),
      ...(options.body ? { "Content-Type": "application/json" } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const text = await response.text();
  assert.ok(response.ok, path + " => " + response.status + " " + text);
  return text ? JSON.parse(text) : null;
}

// 直接读本机 IndexedDB：空间里的计时快照、待同步队列与专注记录。
async function localSpace(page, username) {
  return page.evaluate(async (name) => {
    const open = indexedDB.open("studysteady-local");
    const db = await new Promise((done, fail) => { open.onsuccess = () => done(open.result); open.onerror = () => fail(open.error); });
    const request = db.transaction("spaces", "readonly").objectStore("spaces").getAll();
    const spaces = await new Promise((done, fail) => { request.onsuccess = () => done(request.result); request.onerror = () => fail(request.error); });
    const space = spaces.find((entry) => entry.account?.username === name);
    if (!space) return null;
    const timer = space.timer;
    return {
      id: space.id,
      epoch: space.dataEpoch || null,
      queue: (space.queue || []).map((item) => ({ kind: item.kind, action: item.action, id: item.id })),
      timer: timer ? { duration: timer.duration, remaining: timer.remaining, running: timer.running, sessionId: timer.sessionId, revision: Number.isInteger(timer.revision) ? timer.revision : null } : null,
      sessions: (space.data?.sessions || []).map((item) => ({ id: item.id, minutes: item.minutes })),
    };
  }, username);
}

async function readControl(page, key) {
  return page.evaluate(async (storeKey) => {
    const open = indexedDB.open("studysteady-local");
    const db = await new Promise((done, fail) => { open.onsuccess = () => done(open.result); open.onerror = () => fail(open.error); });
    const request = db.transaction("control", "readonly").objectStore("control").get(storeKey);
    return await new Promise((done, fail) => {
      request.onsuccess = () => done(request.result === undefined ? null : request.result);
      request.onerror = () => fail(request.error);
    });
  }, key);
}

const fireOnline = (page) => page.evaluate(() => window.dispatchEvent(new Event("online")));
const fireVisible = (page) => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));

// 场景一：断网后在本机结束本轮，恢复联网后结算一次、界面回到已同步。
async function reconnectScenario() {
  const startedAt = Date.now();
  const context = await browser.newContext();
  const page = await context.newPage();
  const username = "timer_pending_reconnect";
  // 只做记录不做断言：确认本轮结算实际走了哪条接口。
  const calls = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/v1/")) calls.push(request.method() + " " + url.pathname);
  });
  try {
    await signIn(page, username, true);
    const cookie = await cookieHeader(context);
    const accountId = (await request(cookie, null, "/auth/session")).data[0].account.id;
    const current = () => request(cookie, accountId, "/focus-timers/current");
    const sessions = () => request(cookie, accountId, "/focus-sessions");

    await page.getByRole("button", { name: "开始专注" }).click();
    await page.getByRole("button", { name: "暂停专注" }).waitFor({ timeout: 20000 });
    let timerId = null;
    await expect.poll(async () => {
      timerId = (await current()).data?.id || null;
      return timerId;
    }, { timeout: 20000 }).toBeTruthy();

    let local = null;
    await expect.poll(async () => {
      local = await localSpace(page, username);
      return Boolean(local?.timer && local.timer.revision && local.queue.length === 0);
    }, { timeout: 20000 }).toBe(true);
    assert.equal(local.timer.sessionId, timerId, "本机计时编号与服务器轮次一致");
    assert.equal(local.timer.running, true);

    // 让这一轮真的专注几秒，再断网并在本机结束。
    await page.waitForTimeout(6000);
    await context.setOffline(true);
    await page.getByRole("button", { name: "重置专注计时" }).click();

    await expect.poll(async () => {
      local = await localSpace(page, username);
      const queued = Boolean(local?.queue.some((item) => item.kind === "timers" && item.action === "update"));
      return Boolean(local && local.timer && !local.timer.running && local.timer.remaining > 0 && queued && local.sessions.length === 1);
    }, { timeout: 20000 }).toBe(true);

    const expectedMinutes = (local.timer.duration - local.timer.remaining) / 60;
    assert.ok(expectedMinutes > 0, "实际专注时长应大于 0");
    assert.equal(local.sessions[0].id, local.timer.sessionId, "本机先按本轮编号记一条");
    assert.equal(local.sessions[0].minutes, expectedMinutes, "本机记录按实际专注时长");

    // 断网期间服务器仍是同一轮，且没有专注记录：说明结束动作还留在本机队列。
    const offlineCurrent = (await current()).data;
    assert.equal(offlineCurrent.id, local.timer.sessionId, "断网时服务器仍是同一轮");
    assert.equal(offlineCurrent.status, "running");
    assert.equal((await sessions()).data.length, 0, "断网时不得提前记账");

    // 恢复联网：队列提交结束动作，服务器只结算一次。
    await context.setOffline(false);
    await fireOnline(page);
    await expect.poll(async () => (await current()).data, { timeout: 30000 }).toBe(null);
    const synced = (await sessions()).data;
    assert.equal(synced.length, 1, "重连后该轮只能有一条专注记录");
    assert.equal(synced[0].id, local.timer.sessionId, "记录使用本轮编号");
    assert.equal(synced[0].minutes, expectedMinutes, "重连后的分钟数等于实际专注时长");
    const finished = (await request(cookie, accountId, "/focus-timers/" + encodeURIComponent(local.timer.sessionId))).data;
    assert.equal(finished.status, "ended");
    assert.equal(finished.remainingSeconds, local.timer.remaining);
    assert.ok(Number.isFinite(Date.parse(finished.endedAt)), "结束时间来自本机离线时刻");

    // 本机队列清空、计时快照移除，界面同步状态回到已同步。
    await expect.poll(async () => (await localSpace(page, username))?.queue.length ?? -1, { timeout: 30000 }).toBe(0);
    await expect.poll(async () => (await localSpace(page, username))?.timer, { timeout: 30000 }).toBe(null);
    await page.getByRole("button", { name: "账号与学习空间" }).click();
    const modal = page.getByRole("dialog", { name: "账号与学习空间" });
    await expect(modal).toContainText("已同步", { timeout: 20000 });
    report.scenarios.push({
      name: "重连结算",
      ok: true,
      minutes: expectedMinutes,
      timerPatches: calls.filter((call) => call.startsWith("PATCH /api/v1/focus-timers/")).length,
      reconciliations: calls.filter((call) => call.endsWith("/reconciliations")).length,
      durationMs: Date.now() - startedAt,
    });
    console.log("PASS 场景一 断网结束本轮，重连后 current 为空、只有一条实际时长记录、界面已同步（" + (Date.now() - startedAt) + "ms）");
  } finally {
    await context.close();
  }
}

// 场景二：两台设备同账号，一台开轮并心跳；两台都断网 60 秒后连接状态变 pending，
// 计时不被结束也不记账；恢复联网回到 live，重连核对不得覆盖服务器计时。
async function pendingScenario() {
  const startedAt = Date.now();
  const contextA = await browser.newContext();
  const contextB = await browser.newContext();
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();
  const username = "timer_pending_connection";
  try {
    await signIn(pageA, username, true);
    await signIn(pageB, username, false);
    const cookieA = await cookieHeader(contextA);
    const cookieB = await cookieHeader(contextB);
    const accountId = (await request(cookieA, null, "/auth/session")).data[0].account.id;
    const detail = (id) => request(cookieB, accountId, "/focus-timers/" + encodeURIComponent(id));
    const sessions = () => request(cookieB, accountId, "/focus-sessions");

    await pageA.getByRole("button", { name: "开始专注" }).click();
    await pageA.getByRole("button", { name: "暂停专注" }).waitFor({ timeout: 20000 });
    let timerId = null;
    await expect.poll(async () => {
      timerId = (await request(cookieB, accountId, "/focus-timers/current")).data?.id || null;
      return timerId;
    }, { timeout: 20000 }).toBeTruthy();
    const opening = await detail(timerId);
    const revision = opening.data.revision;
    const initialRemaining = opening.data.remainingSeconds;

    // 设备二也看到同一轮（同账号共享），说明它确实是第二台在线设备。
    await pageB.getByRole("button", { name: "暂停专注" }).waitFor({ timeout: 20000 });

    // 网页端回到前台会立即心跳：确认服务器真的收到在线证据。
    const heartbeat = pageA.waitForResponse((response) => response.request().method() === "POST" && response.url().endsWith("/heartbeats"), { timeout: 20000 });
    await fireVisible(pageA);
    const beat = await heartbeat;
    const beatText = await beat.text();
    assert.equal(beat.status(), 200, beatText);
    const beatBody = JSON.parse(beatText);
    assert.equal(beatBody.data.connection.state, "live");
    assert.ok(beatBody.data.connection.activeDevices >= 1, "心跳后至少一台设备在线");
    await expect.poll(async () => (await detail(timerId)).meta.connection.state, { timeout: 20000 }).toBe("live");

    // 两台设备同时离线：没有新的活动信号，60 秒窗口过后应变 pending。
    await contextA.setOffline(true);
    await contextB.setOffline(true);
    const offlineAt = Date.now();
    await expect.poll(async () => (await detail(timerId)).meta.connection.state, { timeout: LONG, intervals: [2000, 3000] }).toBe("pending");
    const pendingElapsed = Date.now() - offlineAt;

    const pending = await detail(timerId);
    assert.equal(pending.data.status, "running", "pending 不得结束计时");
    assert.equal(pending.data.remainingSeconds, initialRemaining, "pending 不得按最后心跳改写剩余时长");
    assert.equal(pending.data.revision, revision, "pending 不得推进计时版本");
    assert.equal(pending.data.endedAt, undefined, "pending 不得写入结束时间");
    assert.equal(pending.meta.connection.state, "pending");
    assert.equal(pending.meta.connection.activeDevices, 0);
    const pendingCurrent = await request(cookieB, accountId, "/focus-timers/current");
    assert.equal(pendingCurrent.data.id, timerId, "当前轮次仍然存在");
    assert.equal(pendingCurrent.data.status, "running");
    assert.equal(pendingCurrent.meta.connection.state, "pending");
    assert.equal((await sessions()).data.length, 0, "pending 期间不得新增专注记录");
    // 判据直接落在 60 秒窗口上：最新活动信号必须已经超出窗口。
    const lastSeenAge = Date.now() - Date.parse(pending.meta.connection.lastSeenAt);
    assert.ok(lastSeenAge >= 59000, "最新活动信号应已超过 60 秒窗口，实际 " + lastSeenAge + "ms");
    assert.equal(pending.meta.connection.windowSeconds, 60);

    // 设备一恢复联网：心跳回到 live。
    await contextA.setOffline(false);
    await fireOnline(pageA);
    await expect.poll(async () => (await detail(timerId)).meta.connection.state, { timeout: 30000 }).toBe("live");

    // 重连核对走网页端 /reconciliations：只回连接状态，不覆盖服务器计时。
    const reconciliation = pageA.waitForResponse((response) => response.request().method() === "POST" && response.url().endsWith("/reconciliations"), { timeout: 30000 });
    await fireVisible(pageA);
    const reconciled = await reconciliation;
    const reconciledText = await reconciled.text();
    assert.equal(reconciled.status(), 200, reconciledText);
    const reconciledBody = JSON.parse(reconciledText);
    const outcome = reconciledBody.data.outcome;
    const after = await detail(timerId);
    assert.equal(after.data.status, "running", "核对结果不得结束计时");
    assert.equal(after.data.revision, revision, "核对结果不得改写运行中的计时");
    assert.equal(after.data.remainingSeconds, initialRemaining, "核对结果不得改写剩余时长");
    assert.equal((await sessions()).data.length, 0, "核对不得新增专注记录");
    assert.ok(["in_sync", "needs_decision"].includes(outcome), "核对结果应为 in_sync 或 needs_decision，实际 " + outcome);
    // 记录当时服务器快照与按 deadlineAt 推算的剩余时长，便于判断 needs_decision 的成因。
    const deadlineRemaining = Math.round((Date.parse(pending.data.deadlineAt) - Date.now()) / 1000);
    report.scenarios.push({ name: "待确认连接", ok: true, pendingElapsedMs: pendingElapsed, reconcileOutcome: outcome, serverRemainingSeconds: initialRemaining, deadlineRemainingSeconds: deadlineRemaining, reconcileServerRemaining: reconciledBody.data.timer.remainingSeconds, durationMs: Date.now() - startedAt });
    console.log("PASS 场景二 两台设备离线 60 秒后 pending、计时未结束未记账、恢复联网回到 live（待确认 " + pendingElapsed + "ms，核对结果 " + outcome + "，" + (Date.now() - startedAt) + "ms）");
  } finally {
    await contextA.close();
    await contextB.close();
  }
}

// 场景三（可选）：断网退出返回 pending，账号弹窗分别展示授权/本机/计时三类结果并保留重试入口。
// 恢复联网后自动重试：授权撤销、本机已清理、计时由在线设备继续，不结束另一台设备的轮次。
async function logoutPendingScenario() {
  const startedAt = Date.now();
  const contextA = await browser.newContext();
  const contextB = await browser.newContext();
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();
  const username = "timer_pending_logout";
  try {
    await signIn(pageA, username, true);
    await signIn(pageB, username, false);
    const cookieA = await cookieHeader(contextA);
    const cookieB = await cookieHeader(contextB);
    const session = (await request(cookieA, null, "/auth/session")).data[0];
    const accountId = session.account.id;
    const grantId = session.grantId;

    await pageA.getByRole("button", { name: "开始专注" }).click();
    await pageA.getByRole("button", { name: "暂停专注" }).waitFor({ timeout: 20000 });
    let timerId = null;
    await expect.poll(async () => {
      timerId = (await request(cookieB, accountId, "/focus-timers/current")).data?.id || null;
      return timerId;
    }, { timeout: 20000 }).toBeTruthy();
    const opening = (await request(cookieB, accountId, "/focus-timers/" + encodeURIComponent(timerId))).data;
    const revision = opening.revision;
    await pageB.getByRole("button", { name: "暂停专注" }).waitFor({ timeout: 20000 });

    // 创建操作已同步：退出时不会有待同步修改，形态与真实用户一致。
    await expect.poll(async () => (await localSpace(pageA, username))?.queue.length ?? -1, { timeout: 20000 }).toBe(0);
    const before = await localSpace(pageA, username);
    assert.equal(before.timer.sessionId, timerId);
    assert.ok(Number.isInteger(before.timer.revision));

    // 断网后退出：授权撤销请求发不出去，界面必须分别展示三类结果并保留重试入口。
    await contextA.setOffline(true);
    await pageA.waitForTimeout(1500);
    await pageA.getByRole("button", { name: "账号与学习空间" }).click();
    const modal = pageA.getByRole("dialog", { name: "账号与学习空间" });
    await modal.getByRole("button", { name: "退出当前账号" }).click();
    await modal.getByRole("button", { name: "退出并清理" }).click();
    await expect(modal).toContainText("上次退出结果", { timeout: 20000 });
    await expect(modal).toContainText("授权：设备授权待联网撤销");
    await expect(modal).toContainText("本机：本机数据已清理");
    await expect(modal).toContainText("计时：计时待确认（不会自动结束）");
    await expect(modal).toContainText("个退出尚未完成");
    const retry = modal.getByRole("button", { name: "重试撤销" });
    await expect(retry).toBeVisible();

    // 离线点重试只能失败，但入口保留、待处理标记不会被悄悄清掉。
    await retry.click();
    await expect(modal.getByRole("alert")).toBeVisible({ timeout: 15000 });
    await expect(modal).toContainText("个退出尚未完成");
    const queuedLogouts = await readControl(pageA, "pendingLogouts");
    assert.equal(queuedLogouts.length, 1, "待重试的退出操作保留在本机");
    assert.equal(queuedLogouts[0].grantId, grantId);
    assert.equal(await localSpace(pageA, username), null, "本机账号空间已清理");

    // 恢复联网后自动重试：服务器没有这次退出记录，会重放完整退出请求。
    await contextA.setOffline(false);
    await fireOnline(pageA);
    await expect.poll(async () => (await request(cookieA, null, "/auth/logout-operations/" + encodeURIComponent(grantId))).data.timerOutcome, { timeout: 40000 }).not.toBe("pending");
    const operation = (await request(cookieA, null, "/auth/logout-operations/" + encodeURIComponent(grantId))).data;
    assert.equal(operation.revoked, true, "授权已撤销");
    assert.equal(operation.timerOutcome, "continued", "另一台设备在线时计时继续");
    assert.equal(operation.timerId, timerId);
    await expect(modal).not.toContainText("个退出尚未完成", { timeout: 20000 });
    assert.deepEqual(await readControl(pageA, "pendingLogouts"), [], "重试完成后移除待处理标记");

    // 另一台设备的轮次没有被退出重试结束，也没有多出专注记录。
    const stillRunning = await request(cookieB, accountId, "/focus-timers/" + encodeURIComponent(timerId));
    assert.equal(stillRunning.data.status, "running", "重试不得结束另一台设备的轮次");
    assert.equal(stillRunning.data.revision, revision, "重试不得改写运行中的计时");
    assert.equal((await request(cookieB, accountId, "/focus-sessions")).data.length, 0, "重试不得新增专注记录");
    await expect(pageB.getByRole("button", { name: "暂停专注" })).toBeVisible();
    report.scenarios.push({ name: "退出待处理", ok: true, timerOutcome: operation.timerOutcome, durationMs: Date.now() - startedAt });
    console.log("PASS 场景三 断网退出显示三类结果与重试入口，联网重试后授权撤销、计时由另一台设备继续且未被结束（" + (Date.now() - startedAt) + "ms）");
  } finally {
    await contextA.close();
    await contextB.close();
  }
}

try {
  const startedAt = Date.now();
  await reconnectScenario();
  await pendingScenario();
  await logoutPendingScenario();
  console.log("PASS timer-pending.e2e.mjs 全部 " + report.scenarios.length + " 个场景通过，总耗时 " + (Date.now() - startedAt) + "ms");
  console.log("REPORT " + JSON.stringify(report.scenarios));
} finally {
  await browser.close();
  await new Promise((done) => server.close(done));
  backend.close();
}

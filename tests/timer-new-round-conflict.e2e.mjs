import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import express from "express";
import { resolve } from "node:path";
import { createApp } from "../server/app.js";
import { listenForHttp } from "./listen.mjs";

// 隔离的数据库与浏览器配置：两台设备离线各开一轮，联网后由用户选择保留哪一轮。
const backend = createApp({ dbPath: ":memory:", mailer: { async sendMail() {} } });
backend.app.use(express.static(resolve("dist")));
backend.app.use((req, res) => res.sendFile(resolve("dist/index.html")));
const server = await listenForHttp(backend.app);
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true });
const first = await browser.newContext();
const second = await browser.newContext();
const USERNAME = "timer_new_round";

async function signIn(page, register) {
  await page.goto(origin);
  await page.getByRole("button", { name: "账号与学习空间" }).click();
  const modal = page.getByRole("dialog", { name: "账号与学习空间" });
  await modal.getByRole("button", { name: register ? "注册" : "登录", exact: true }).click();
  await modal.getByLabel("用户名").fill(USERNAME);
  await modal.getByLabel("密码", { exact: true }).fill("secure-password-123");
  await modal.getByRole("button", { name: register ? "注册并登录" : "登录", exact: true }).click();
  await modal.getByText("已同步", { exact: false }).waitFor({ timeout: 20000 });
  await modal.getByRole("button", { name: "关闭弹窗" }).click();
}

async function api(page, accountId, path, method = "GET") {
  return page.evaluate(async ({ accountId, path, method }) => {
    const response = await fetch(`/api/v1${path}`, { method, headers: { "X-Account-Id": accountId } });
    return response.status === 204 ? null : (await response.json());
  }, { accountId, path, method });
}

// 直接读本机 IndexedDB，确认队列与本地计时状态，而不是只相信界面文案。
async function localSpace(page) {
  return page.evaluate(async (username) => {
    const open = indexedDB.open("studysteady-local");
    const db = await new Promise((done, fail) => { open.onsuccess = () => done(open.result); open.onerror = () => fail(open.error); });
    const request = db.transaction("spaces", "readonly").objectStore("spaces").getAll();
    const spaces = await new Promise((done, fail) => { request.onsuccess = () => done(request.result); request.onerror = () => fail(request.error); });
    const space = spaces.find((entry) => entry.account?.username === username);
    if (!space) return null;
    return {
      queue: (space.queue || []).map((item) => ({ kind: item.kind, action: item.action, id: item.id, timerRoundConflict: !!item.timerRoundConflict, roundConflictId: item.roundConflictId || null })),
      timer: space.timer || null,
      sessions: (space.data?.sessions || []).map((item) => ({ id: item.id, minutes: item.minutes })),
    };
  }, USERNAME);
}

try {
  const a = await first.newPage(), b = await second.newPage();
  await signIn(a, true); await signIn(b, false);
  const accountId = await a.evaluate(async () => (await (await fetch("/api/v1/auth/session")).json()).data[0].account.id);

  // 两台设备各自离线开一轮：本机各自保存计时并排队等待上传。
  await first.setOffline(true); await second.setOffline(true);
  await a.getByRole("button", { name: "开始专注" }).click();
  await a.waitForTimeout(2500);
  await b.getByRole("button", { name: "开始专注" }).click();

  let attempts = 0;
  b.on("request", (request) => { if (request.url().endsWith("/focus-timers") && request.method() === "POST") attempts += 1; });
  const rejected = b.waitForResponse((response) => response.url().endsWith("/focus-timers") && response.status() === 409, { timeout: 25000 });
  await first.setOffline(false);
  await expect.poll(async () => (await api(a, accountId, "/focus-timers/current")).data?.id || null, { timeout: 25000 }).toBeTruthy();
  await second.setOffline(false);
  await rejected;

  // 第二台设备的轮次成为候选，服务器保留两轮而不是直接拒绝。
  let openConflict = null;
  await expect.poll(async () => {
    const body = await api(a, accountId, "/focus-timers/round-conflicts");
    openConflict = (body.data || []).find((item) => item.state === "open") || null;
    return Boolean(openConflict);
  }, { timeout: 25000 }).toBe(true);
  const detail = (await api(a, accountId, `/focus-timers/round-conflicts/${openConflict.id}`)).data;
  assert.equal(detail.candidates.length, 2, "冲突应保留两轮候选");
  const serverCandidate = detail.candidates.find((candidate) => candidate.id === "server");
  const offlineCandidate = detail.candidates.find((candidate) => candidate.id !== "server");
  assert.ok(serverCandidate?.round?.id, "服务器候选应包含活动轮");
  assert.ok(offlineCandidate?.round?.id, "离线候选应包含本机轮次");

  let createOperation = null;
  await expect.poll(async () => {
    const space = await localSpace(b);
    createOperation = (space?.queue || []).find((item) => item.kind === "timers" && item.action === "create") || null;
    return createOperation?.timerRoundConflict === true;
  }, { timeout: 20000 }).toBe(true);
  assert.ok(createOperation, "409 之后本机轮次必须保留在队列里");
  assert.equal(createOperation.roundConflictId, openConflict.id, "队列项要记住冲突编号，避免重复提交候选");

  // 界面：看到候选、选择保留本机这一轮。
  await b.reload();
  await b.getByRole("button", { name: "账号与学习空间" }).click();
  const modal = b.getByRole("dialog", { name: "账号与学习空间" });
  await modal.getByText("两台设备离线时各开启了一轮专注", { exact: false }).waitFor({ timeout: 20000 });
  await modal.getByRole("button", { name: "处理计时冲突" }).click();
  await modal.getByRole("button", { name: /待选择/ }).click();
  await expect.poll(async () => modal.getByRole("radio").count(), { timeout: 15000 }).toBe(2);
  await modal.getByText("落败轮会按实际专注时长", { exact: false }).waitFor();
  await modal.getByRole("radio", { name: /离线设备轮次/ }).check();
  await modal.getByRole("button", { name: "保留所选轮次" }).click();

  // 两端最终看到同一轮；落败轮只生成一条按实际时长计算的专注记录。
  await expect.poll(async () => (await api(a, accountId, "/focus-timers/current")).data?.id || null, { timeout: 25000 }).toBe(offlineCandidate.round.id);
  const sessions = (await api(a, accountId, "/focus-sessions")).data;
  assert.equal(sessions.length, 1, "落败轮只能生成一条专注记录");
  assert.equal(sessions[0].id, serverCandidate.round.id, "落败的服务器轮次按 sessionId 记录");
  assert.ok(sessions[0].minutes > 0, "落败轮按实际专注时长记账");

  await expect.poll(async () => (await localSpace(a))?.timer?.sessionId || null, { timeout: 25000 }).toBe(offlineCandidate.round.id);
  await expect.poll(async () => (await localSpace(b))?.queue.length ?? -1, { timeout: 25000 }).toBe(0);
  await expect.poll(async () => ((await localSpace(b))?.sessions || []).filter((item) => item.id === serverCandidate.round.id).length, { timeout: 25000 }).toBe(1);
  await b.getByRole("button", { name: "计时轮次冲突" }).click();
  await modal.getByRole("button", { name: /已处理/ }).waitFor({ timeout: 15000 });
  await b.waitForTimeout(6000);
  assert.equal(attempts, 1, "冲突处理后不能自动重复提交创建操作");
  console.log("PASS 两台离线各开一轮，联网后出现候选、选择胜者，两端同一轮且只有一条实际时长记录");
} finally {
  await first.close(); await second.close(); await browser.close();
  await new Promise((done) => server.close(done)); backend.close();
}

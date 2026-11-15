import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import express from "express";
import { resolve } from "node:path";
import { createApp } from "../server/app.js";
import { listenForHttp } from "./listen.mjs";

const backend = createApp({ dbPath: ":memory:", mailer: { async sendMail() {} } });
backend.app.use(express.static(resolve("dist")));
backend.app.use((req, res) => res.sendFile(resolve("dist/index.html")));
const server = await listenForHttp(backend.app);
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true });
const first = await browser.newContext(), second = await browser.newContext();

async function signIn(page, register) {
  await page.goto(origin);
  await page.getByRole("button", { name: "账号与学习空间" }).click();
  const modal = page.getByRole("dialog", { name: "账号与学习空间" });
  await modal.getByRole("button", { name: register ? "注册" : "登录", exact: true }).click();
  await modal.getByLabel("用户名").fill("timer_conflict");
  await modal.getByLabel("密码", { exact: true }).fill("secure-password-123");
  await modal.getByRole("button", { name: register ? "注册并登录" : "登录", exact: true }).click();
  await modal.getByText("已同步", { exact: false }).waitFor({ timeout: 20000 });
  await modal.getByRole("button", { name: "关闭弹窗" }).click();
}
try {
  const a = await first.newPage(), b = await second.newPage();
  await signIn(a, true);
  await signIn(b, false);
  const accountId = await a.evaluate(async () => (await (await fetch("/api/v1/auth/session")).json()).data[0].account.id);
  await a.getByRole("button", { name: "开始专注" }).click();
  await b.getByRole("button", { name: "暂停专注" }).waitFor({ timeout: 20000 });
  await first.setOffline(true);
  await a.getByRole("button", { name: "暂停专注" }).click();
  await b.getByRole("button", { name: "暂停专注" }).click();
  await expect.poll(() => b.evaluate(async (id) => (await (await fetch("/api/v1/focus-timers/current", { headers: { "X-Account-Id": id } })).json()).data?.status, accountId), { timeout: 20000 }).toBe("paused");
  await first.setOffline(false);
  await a.getByRole("button", { name: "账号与学习空间" }).click();
  const modal = a.getByRole("dialog", { name: "账号与学习空间" });
  await modal.getByText("有冲突待处理", { exact: false }).waitFor({ timeout: 20000 });
  const conflict = await a.evaluate(async (id) => (await (await fetch("/api/v1/sync/conflicts", { headers: { "X-Account-Id": id } })).json()).data.find((item) => item.entity === "timers"), accountId);
  const local = conflict.candidates.find((entry) => entry.deviceId === "web");
  assert.equal(local.data.status, "paused");
  assert.ok(Number.isInteger(local.data.remainingSeconds));
  assert.ok(Number.isInteger(local.data.durationSeconds));
  await modal.getByRole("button", { name: "查看同步冲突" }).click();
  await modal.getByRole("button", { name: /^学习数据 ·/ }).first().click();
  await modal.locator(`input[value="${local.id}"]`).check();
  const resolution = a.waitForResponse((response) => response.url().endsWith("/resolve"));
  await modal.getByRole("button", { name: "保留所选版本" }).click();
  const response = await resolution;
  assert.equal(response.status(), 200, await response.text());
  await expect.poll(() => a.evaluate(async (id) => (await (await fetch("/api/v1/sync/conflicts", { headers: { "X-Account-Id": id } })).json()).data[0]?.state, accountId), { timeout: 20000 }).toBe("resolved");
  console.log("PASS 离线计时冲突候选字段及选择后解决");
} finally {
  await first.close(); await second.close(); await browser.close();
  await new Promise((done) => server.close(done)); backend.close();
}

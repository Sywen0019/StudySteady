import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import express from "express";
import { resolve } from "node:path";
import { createApp } from "../server/app.js";
import { listenForHttp } from "./listen.mjs";

// Isolated database and browser profiles; no existing accounts or data are touched.
const backend = createApp({ dbPath: ":memory:", mailer: { async sendMail() {} } });
backend.app.use(express.static(resolve("dist")));
backend.app.use((req, res) => res.sendFile(resolve("dist/index.html")));
const server = await listenForHttp(backend.app);
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true });
const first = await browser.newContext();
const second = await browser.newContext();

async function signIn(page, register) {
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "账号与学习空间" }).click();
  const dialog = page.getByRole("dialog", { name: "账号与学习空间" });
  await dialog.getByRole("button", { name: register ? "注册" : "登录", exact: true }).click();
  await dialog.getByLabel("用户名").fill("timer_handoff");
  await dialog.getByLabel("密码", { exact: true }).fill("secure-password-123");
  await dialog.getByRole("button", { name: register ? "注册并登录" : "登录", exact: true }).click();
  await dialog.getByText("已同步", { exact: false }).waitFor({ timeout: 20000 });
  await dialog.getByRole("button", { name: "关闭弹窗" }).click();
}

async function accountId(page) {
  return page.evaluate(async () => (await (await fetch("/api/v1/auth/session")).json()).data[0].account.id);
}

try {
  const a = await first.newPage(), b = await second.newPage();
  await signIn(a, true);
  await signIn(b, false);
  const id = await accountId(a);
  await a.getByRole("button", { name: "开始专注" }).click();
  await b.getByRole("button", { name: "暂停专注" }).waitFor({ timeout: 20000 });
  await b.getByRole("button", { name: "暂停专注" }).click();
  await a.getByRole("button", { name: "继续专注" }).waitFor({ timeout: 20000 });
  await a.getByRole("button", { name: "继续专注" }).click();
  await b.getByRole("button", { name: "暂停专注" }).waitFor({ timeout: 20000 });
  // Wait until at least a couple of real seconds are reflected in the timer.
  await b.waitForFunction(() => {
    const label = document.querySelector(".timer-face strong")?.textContent || "25:00";
    return label !== "25:00" && label !== "24:59";
  }, null, { timeout: 10000 });
  await b.getByRole("button", { name: "重置专注计时" }).click();
  await a.getByRole("button", { name: "开始专注" }).waitFor({ timeout: 20000 });
  await expect.poll(() => a.evaluate(async (account) => {
    const response = await fetch("/api/v1/focus-sessions", { headers: { "X-Account-Id": account } });
    return (await response.json()).data?.length;
  }, id), { timeout: 20000 }).toBe(1);
  const sessions = await a.evaluate(async (account) => (await (await fetch("/api/v1/focus-sessions", { headers: { "X-Account-Id": account } })).json()).data, id);
  assert.equal(sessions.length, 1, "同一轮专注应只生成一条记录");
  assert.ok(sessions[0].minutes > 0 && sessions[0].minutes < 25, "提前结束应按实际时长保存");
  await b.goto(`${origin}/analytics`, { waitUntil: "domcontentloaded" });
  await b.getByText("累计专注", { exact: true }).waitFor();
  await b.getByText("有 1 天，认真投入了学习", { exact: true }).waitFor({ timeout: 20000 });
  await b.getByText("专注时长来自已保存的专注记录", { exact: false }).waitFor();
  console.log("PASS 双设备计时启动、暂停、继续和提前结束，保存单条实际时长记录");
} finally {
  await first.close();
  await second.close();
  await browser.close();
  await new Promise((resolveClose) => server.close(resolveClose));
  backend.close();
}

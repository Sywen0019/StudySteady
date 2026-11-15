import { chromium } from "@playwright/test";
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
  await page.goto(`${origin}/projects`);
  await page.getByRole("button", { name: "账号与学习空间" }).click();
  const dialog = page.getByRole("dialog", { name: "账号与学习空间" });
  await dialog.getByRole("button", { name: register ? "注册" : "登录", exact: true }).click();
  await dialog.getByLabel("用户名").fill("clear_retry_student");
  await dialog.getByLabel("密码", { exact: true }).fill("secure-password-123");
  await dialog.getByRole("button", { name: register ? "注册并登录" : "登录", exact: true }).click();
  await dialog.getByText("已同步", { exact: false }).waitFor({ timeout: 20000 });
  await dialog.getByRole("button", { name: "关闭弹窗" }).click();
}

try {
  const a = await first.newPage(), b = await second.newPage();
  await signIn(a, true);
  await signIn(b, false);
  await a.goto(`${origin}/settings`);
  await a.getByRole("button", { name: "清空数据", exact: true }).click();
  let dialog = a.getByRole("dialog", { name: "清空账号学习数据？" });
  await dialog.getByLabel("并清除本机缓存（保留登录授权）").check();
  await a.route("**/api/v1/data/clear", async (route) => {
    const response = await route.fetch();
    if (!response.ok()) throw new Error(`清空请求未被服务器接受：${response.status()}`);
    await route.abort("failed");
  }, { times: 1 });
  await dialog.getByRole("button", { name: "确认清空", exact: true }).click();
  await dialog.getByRole("alert").waitFor();
  await a.reload();
  await a.getByRole("button", { name: "清空数据", exact: true }).click();
  dialog = a.getByRole("dialog", { name: "清空账号学习数据？" });
  await dialog.getByText("上次清空结果待确认", { exact: false }).waitFor();
  await b.reload();
  await b.getByRole("button", { name: "账号与学习空间" }).click();
  const status = b.getByRole("dialog", { name: "账号与学习空间" });
  await status.getByText("已同步", { exact: false }).waitFor({ timeout: 20000 });
  await status.getByRole("button", { name: "关闭弹窗" }).click();
  await b.getByRole("button", { name: "新建任务", exact: true }).first().click();
  const editor = b.getByRole("dialog", { name: "添加学习任务" });
  await editor.getByLabel("任务名称").fill("清空之后的新任务");
  await editor.getByRole("button", { name: "创建任务", exact: true }).click();
  await editor.waitFor({ state: "hidden" });
  await b.getByRole("button", { name: "账号与学习空间" }).click();
  await status.getByText("已同步", { exact: false }).waitFor({ timeout: 20000 });
  await status.getByRole("button", { name: "关闭弹窗" }).click();
  await dialog.getByRole("button", { name: "确认清空", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  await a.goto(`${origin}/projects`);
  await a.getByText("清空之后的新任务", { exact: true }).waitFor({ timeout: 20000 });
  console.log("PASS 清空响应丢失后重开并安全重试，保留其他设备新增的数据");
} finally {
  await first.close(); await second.close(); await browser.close();
  await new Promise((resolve) => server.close(resolve));
  backend.close();
}

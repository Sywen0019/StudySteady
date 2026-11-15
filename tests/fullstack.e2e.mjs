import { chromium, expect } from "@playwright/test";
import express from "express";
import { resolve } from "node:path";
import { createApp } from "../server/app.js";
import { listenForHttp } from "./listen.mjs";

// Each run uses an in-memory database, independent device profiles and a private port.
const backend = createApp({ dbPath: ":memory:", mailer: { async sendMail() {} } });
backend.app.use(express.static(resolve("dist")));
backend.app.use((req, res) => res.sendFile(resolve("dist/index.html")));
const server = await listenForHttp(backend.app);
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true });
const first = await browser.newContext();
const second = await browser.newContext();

async function signIn(page, register, username = "fullstack_student") {
  await page.goto(`${origin}/projects`, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "账号与学习空间" }).click();
  const dialog = page.getByRole("dialog", { name: "账号与学习空间" });
  await dialog.getByRole("button", { name: register ? "注册" : "登录", exact: true }).click();
  await dialog.getByLabel("用户名").fill(username);
  await dialog.getByLabel("密码", { exact: true }).fill("secure-password-123");
  await dialog.getByRole("button", { name: register ? "注册并登录" : "登录", exact: true }).click();
  await dialog.getByText(`当前：${username}`, { exact: false }).waitFor();
  await dialog.getByText("已同步", { exact: false }).waitFor({ timeout: 20000 });
  await dialog.getByRole("button", { name: "关闭弹窗" }).click();
}

async function createTask(page, title) {
  await page.getByRole("button", { name: "新建任务", exact: true }).first().click();
  const dialog = page.getByRole("dialog", { name: "添加学习任务" });
  await dialog.getByLabel("任务名称").fill(title);
  await dialog.getByRole("button", { name: "创建任务", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  await page.getByText(title, { exact: true }).waitFor();
}

async function renameTask(page, oldTitle, newTitle) {
  await page.getByText(oldTitle, { exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "编辑学习任务" });
  await dialog.getByLabel("任务名称").fill(newTitle);
  await dialog.getByRole("button", { name: "保存修改", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
}

try {
  const a = await first.newPage(), b = await second.newPage();
  await signIn(a, true);
  await signIn(b, false);
  await createTask(a, "设备一的学习计划");
  await b.getByText("设备一的学习计划", { exact: true }).waitFor({ timeout: 20000 });
  await createTask(a, "待解决冲突的任务");
  await b.getByText("待解决冲突的任务", { exact: true }).waitFor({ timeout: 20000 });
  await first.setOffline(true);
  await second.setOffline(true);
  await renameTask(a, "待解决冲突的任务", "设备一的冲突版本");
  await renameTask(b, "待解决冲突的任务", "设备二的冲突版本");
  await first.setOffline(false);
  await a.getByRole("button", { name: "账号与学习空间" }).click();
  let conflictDialog = a.getByRole("dialog", { name: "账号与学习空间" });
  await conflictDialog.getByText("已同步", { exact: false }).waitFor({ timeout: 20000 });
  await conflictDialog.getByRole("button", { name: "关闭弹窗" }).click();
  await second.setOffline(false);
  await b.getByRole("button", { name: "账号与学习空间" }).click();
  conflictDialog = b.getByRole("dialog", { name: "账号与学习空间" });
  await conflictDialog.getByText("有冲突待处理", { exact: false }).waitFor({ timeout: 20000 });
  await conflictDialog.getByRole("button", { name: "查看同步冲突" }).click();
  await conflictDialog.getByRole("button", { name: /^任务 ·/ }).first().click();
  await conflictDialog.getByLabel(/设备二的冲突版本/).check();
  await conflictDialog.getByRole("button", { name: "保留所选版本" }).click();
  await conflictDialog.getByRole("button", { name: "关闭弹窗" }).click();
  await a.getByText("设备二的冲突版本", { exact: true }).waitFor({ timeout: 20000 });
  await first.setOffline(true);
  await createTask(a, "离线时新增的任务");
  await a.reload({ waitUntil: "domcontentloaded" });
  await a.getByText("离线时新增的任务", { exact: true }).waitFor();
  await first.setOffline(false);
  await b.getByText("离线时新增的任务", { exact: true }).waitFor({ timeout: 20000 });
  await signIn(a, true, "second_student");
  await createTask(a, "第二个账号的计划");
  await first.setOffline(true);
  await a.getByRole("button", { name: "账号与学习空间" }).click();
  let accountDialog = a.getByRole("dialog", { name: "账号与学习空间" });
  await accountDialog.getByRole("button", { name: "fullstack_student", exact: true }).click();
  await a.getByText("设备一的学习计划", { exact: true }).waitFor();
  if (await a.getByText("第二个账号的计划", { exact: true }).count()) throw new Error("切换账号后显示了其他账号的任务");
  await a.getByRole("button", { name: "账号与学习空间" }).click();
  accountDialog = a.getByRole("dialog", { name: "账号与学习空间" });
  await accountDialog.getByRole("button", { name: "second_student", exact: true }).click();
  await a.getByText("第二个账号的计划", { exact: true }).waitFor();
  if (await a.getByText("设备一的学习计划", { exact: true }).count()) throw new Error("不同账号的数据没有隔离");
  await a.getByRole("button", { name: "账号与学习空间" }).click();
  accountDialog = a.getByRole("dialog", { name: "账号与学习空间" });
  await accountDialog.getByRole("button", { name: "退出当前账号" }).click();
  const discard = accountDialog.getByRole("button", { name: "放弃未同步修改并退出" });
  if (await discard.count()) await discard.click();
  else await accountDialog.getByRole("button", { name: "退出并清理" }).click();
  await accountDialog.getByText("当前：游客", { exact: false }).waitFor();
  if (await accountDialog.getByRole("button", { name: "second_student", exact: true }).count()) throw new Error("退出后该账号仍保留在本机");
  await accountDialog.getByRole("button", { name: "fullstack_student", exact: true }).click();
  await a.getByText("设备一的学习计划", { exact: true }).waitFor();
  await first.setOffline(false);
  await expect.poll(() => a.evaluate(async () => {
    const response = await fetch("/api/v1/auth/session");
    const data = await response.json();
    const names = data.data.map((entry) => entry.account.username);
    return names.includes("fullstack_student") && !names.includes("second_student");
  }), { timeout: 20000 }).toBe(true);
  const anotherTab = await first.newPage();
  await anotherTab.goto(`${origin}/projects`, { waitUntil: "domcontentloaded" });
  await anotherTab.getByText("设备一的学习计划", { exact: true }).waitFor();
  await a.getByRole("button", { name: "账号与学习空间" }).click();
  accountDialog = a.getByRole("dialog", { name: "账号与学习空间" });
  await accountDialog.getByRole("button", { name: "退出当前账号" }).click();
  await accountDialog.getByRole("button", { name: "退出并清理" }).click();
  await accountDialog.getByText("当前：游客", { exact: false }).waitFor();
  await anotherTab.getByText("设备一的学习计划", { exact: true }).waitFor({ state: "hidden", timeout: 10000 });
  await b.getByText("设备一的学习计划", { exact: true }).waitFor();
  console.log("PASS 双设备同步、离线冲突处理、账号切换、离线退出及多标签页清理");
} finally {
  await first.close();
  await second.close();
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
  backend.close();
}

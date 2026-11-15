import { chromium } from "@playwright/test";
import express from "express";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createApp } from "../server/app.js";
import { listenForHttp } from "./listen.mjs";

// 重置后旧队列的三条路径：导出、作为新数据导入、放弃并清理。
// 只写不跑：由 lead 统一构建 dist/ 后执行（依赖真实前端构建产物）。
const backend = createApp({ dbPath: ":memory:", mailer: { async sendMail() {} } });
backend.app.use(express.static(resolve("dist")));
backend.app.use((req, res) => res.sendFile(resolve("dist/index.html")));
const server = await listenForHttp(backend.app);
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true });
const first = await browser.newContext({ acceptDownloads: true });
const second = await browser.newContext({ acceptDownloads: true });

async function signIn(page, register) {
  await page.goto(`${origin}/projects`);
  await page.getByRole("button", { name: "账号与学习空间" }).click();
  const dialog = page.getByRole("dialog", { name: "账号与学习空间" });
  await dialog.getByRole("button", { name: register ? "注册" : "登录", exact: true }).click();
  await dialog.getByLabel("用户名").fill("settings_recovery_student");
  await dialog.getByLabel("密码", { exact: true }).fill("secure-password-123");
  await dialog.getByRole("button", { name: register ? "注册并登录" : "登录", exact: true }).click();
  await dialog.getByText("已同步", { exact: false }).waitFor({ timeout: 20000 });
  await dialog.getByRole("button", { name: "关闭弹窗" }).click();
}

async function createTask(page, title) {
  await page.getByRole("button", { name: "新建任务", exact: true }).first().click();
  const editor = page.getByRole("dialog", { name: "添加学习任务" });
  await editor.getByLabel("任务名称").fill(title);
  await editor.getByRole("button", { name: "创建任务", exact: true }).click();
  await editor.waitFor({ state: "hidden" });
}

async function waitSynced(page) {
  await page.getByRole("button", { name: "账号与学习空间" }).click();
  const dialog = page.getByRole("dialog", { name: "账号与学习空间" });
  await dialog.getByText("已同步", { exact: false }).waitFor({ timeout: 20000 });
  await dialog.getByRole("button", { name: "关闭弹窗" }).click();
}

async function clearAccount(page, { clearLocal = true } = {}) {
  await page.goto(`${origin}/settings`);
  await page.getByRole("button", { name: "清空数据", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "清空账号学习数据？" });
  const checkbox = dialog.getByLabel("并清除本机缓存（保留登录授权）");
  if (clearLocal) await checkbox.check();
  else await checkbox.uncheck();
  await dialog.getByRole("button", { name: "确认清空", exact: true }).click();
  await dialog.waitFor({ state: "hidden", timeout: 20000 });
}

try {
  const a = await first.newPage();
  const b = await second.newPage();
  await signIn(a, true);
  await signIn(b, false);
  await createTask(a, "旧代次任务");
  await waitSynced(a);
  await b.reload();
  await waitSynced(b);

  // ---- 场景一：账号被另一台设备重置后，本机旧队列被隔离保留 ----
  await first.setOffline(true).catch(() => {});
  await createTask(a, "离线新增任务");
  await clearAccount(b);
  await first.setOffline(false).catch(() => {});
  await a.goto(`${origin}/settings`);
  const recovery = a.getByTestId("stale-recovery");
  await recovery.waitFor({ timeout: 20000 });
  await recovery.getByText("本机共 1 项待处理副本", { exact: false }).waitFor();
  await recovery.getByText("离线新增任务", { exact: true }).waitFor();

  // 导出失败不能删除本机副本：这里验证“导出成功”后队列仍在，随后再验证失败路径。
  const downloadPromise = a.waitForEvent("download", { timeout: 20000 });
  await recovery.getByRole("button", { name: "导出待处理备份" }).click();
  const download = await downloadPromise;
  const savedPath = join(tmpdir(), "studysteady-pending-" + Date.now() + ".json");
  await download.saveAs(savedPath);
  const exported = JSON.parse(await readFile(savedPath, "utf8"));
  if (exported.version !== 1) throw new Error("导出的待处理备份格式不正确");
  if (!JSON.stringify(exported).includes("离线新增任务")) throw new Error("导出的备份缺少本机待处理内容");
  await recovery.getByText("已导出备份文件", { exact: false }).waitFor();
  await recovery.getByText("本机共 1 项待处理副本", { exact: false }).waitFor();

  // 导入预览失败：只提示原因，不删除本机队列。
  await a.route("**/api/v1/data/import-previews", (route) => route.fulfill({
    status: 409,
    contentType: "application/problem+json",
    body: JSON.stringify({ title: "账号数据已变化", detail: "账号数据已变化，请重新预览", status: 409, code: "PREVIEW_STALE" }),
  }), { times: 1 });
  await recovery.getByRole("button", { name: "作为新数据导入当前账号" }).click();
  await recovery.getByRole("alert").waitFor({ timeout: 20000 });
  await recovery.getByText("导入预览失败，本机副本仍保留", { exact: false }).waitFor();
  await recovery.getByText("本机共 1 项待处理副本", { exact: false }).waitFor();

  // 作为新数据导入当前账号：预览 → 确认追加导入 → 云端口径重建数据。
  await recovery.getByRole("button", { name: "作为新数据导入当前账号" }).click();
  const preview = a.getByRole("dialog", { name: "预览导入数据" });
  await preview.waitFor({ timeout: 20000 });
  await preview.getByText("离线新增任务", { exact: true }).waitFor();
  await preview.getByRole("button", { name: "确认追加导入" }).click();
  await preview.waitFor({ state: "hidden", timeout: 20000 });
  await recovery.waitFor({ state: "hidden", timeout: 20000 });
  await a.goto(`${origin}/projects`);
  await a.getByText("离线新增任务", { exact: true }).first().waitFor({ timeout: 20000 });
  // 导入的任务没有截止日期，总览页不会列出它；另一台设备要先到项目页断言。
  await b.goto(`${origin}/projects`);
  await b.getByText("离线新增任务", { exact: true }).first().waitFor({ timeout: 20000 });

  // ---- 场景二：明确放弃并清理本机副本 ----
  await createTask(a, "放弃验证任务");
  await waitSynced(a);
  await b.reload();
  await waitSynced(b);
  await first.setOffline(true).catch(() => {});
  await createTask(a, "放弃的离线任务");
  await clearAccount(b);
  await first.setOffline(false).catch(() => {});
  await a.goto(`${origin}/settings`);
  await recovery.waitFor({ timeout: 20000 });
  await recovery.getByText("放弃的离线任务", { exact: true }).waitFor();
  await recovery.getByRole("button", { name: "放弃并清理本机副本" }).click();
  const confirm = a.getByRole("dialog", { name: "放弃本机旧副本？" });
  await confirm.waitFor();
  await confirm.getByRole("button", { name: "放弃并清理", exact: true }).click();
  await confirm.waitFor({ state: "hidden", timeout: 20000 });
  await recovery.waitFor({ state: "hidden", timeout: 20000 });
  await a.goto(`${origin}/projects`);
  if (await a.getByText("放弃的离线任务", { exact: true }).count()) throw new Error("放弃后旧副本仍显示在本机");
  await b.reload();
  if (await b.getByText("放弃的离线任务", { exact: true }).count()) throw new Error("旧代次数据被写回了账号");
  console.log("PASS 重置后旧队列：导出保留唯一副本、作为新数据导入、明确放弃并清理");
} finally {
  await first.close();
  await second.close();
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
  backend.close();
}

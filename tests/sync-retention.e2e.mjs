import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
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

async function register(page, name) {
  await page.goto(`${origin}/projects`);
  await page.getByRole("button", { name: "账号与学习空间" }).click();
  const dialog = page.getByRole("dialog", { name: "账号与学习空间" });
  await dialog.getByRole("button", { name: "注册", exact: true }).click();
  await dialog.getByLabel("用户名").fill(name);
  await dialog.getByLabel("密码", { exact: true }).fill("secure-password-123");
  await dialog.getByRole("button", { name: "注册并登录" }).click();
  await dialog.getByText("已同步", { exact: false }).waitFor({ timeout: 20000 });
  await dialog.getByRole("button", { name: "关闭弹窗" }).click();
}

async function createTask(page, title) {
  await page.getByRole("button", { name: "新建任务", exact: true }).first().click();
  const dialog = page.getByRole("dialog", { name: "添加学习任务" });
  await dialog.getByLabel("任务名称").fill(title);
  await dialog.getByRole("button", { name: "创建任务", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
}

async function inspect(page) {
  return page.evaluate(async () => {
    const open = indexedDB.open("studysteady-local");
    const db = await new Promise((done, fail) => { open.onsuccess = () => done(open.result); open.onerror = () => fail(open.error); });
    const tx = db.transaction(["control", "spaces"], "readonly");
    const selected = tx.objectStore("control").get("activeSpace");
    const all = tx.objectStore("spaces").getAll();
    await new Promise((done, fail) => { tx.oncomplete = done; tx.onabort = () => fail(tx.error); });
    return all.result.find((record) => record.id === selected.result);
  });
}

try {
  for (const scenario of [
    { name: "epoch_student", code: "DATA_EPOCH_MISMATCH", status: 409, flag: "staleEpoch", title: "旧代次本机修改" },
    { name: "expired_student", code: "OPERATION_RESULT_EXPIRED", status: 410, flag: "resultExpired", title: "结果过期的本机修改" },
  ]) {
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await register(page, scenario.name);
      let attempts = 0;
      await page.route("**/api/v1/tasks", async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        attempts += 1;
        await route.fulfill({ status: scenario.status, contentType: "application/problem+json", body: JSON.stringify({ code: scenario.code, detail: scenario.code, applied: scenario.status === 410 }) });
      });
      await createTask(page, scenario.title);
      await page.waitForFunction(async (flag) => {
        const open = indexedDB.open("studysteady-local");
        const db = await new Promise((done) => { open.onsuccess = () => done(open.result); });
        const tx = db.transaction("spaces", "readonly"), request = tx.objectStore("spaces").getAll();
        return await new Promise((done) => { request.onsuccess = () => done(request.result.some((space) => space.queue?.some((item) => item[flag]))); });
      }, scenario.flag, { timeout: 20000 });
      await page.reload();
      await page.getByText(scenario.title, { exact: true }).waitFor();
      await page.getByRole("button", { name: "账号与学习空间" }).click();
      const dialog = page.getByRole("dialog", { name: "账号与学习空间" });
      await dialog.getByText("需要处理本机修改", { exact: false }).waitFor();
      await dialog.getByText(scenario.flag === "staleEpoch" ? /1 项本机修改因此无法继续同步/ : /1 项本机修改的同步结果需要核对/).waitFor();
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        dialog.getByRole("button", { name: "导出本机数据备份" }).click(),
      ]);
      const backup = JSON.parse(await readFile(await download.path(), "utf8"));
      assert.equal(backup.tasks[0].title, scenario.title, "导出应包含保留的本机内容");
      const record = await inspect(page);
      assert.equal(record.queue.length, 1);
      assert.equal(record.queue[0][scenario.flag], true);
      assert.equal(record.data.tasks[0].title, scenario.title);
      if (scenario.flag === "staleEpoch") {
        await dialog.getByRole("button", { name: "注册", exact: true }).click();
        await dialog.getByLabel("用户名").fill("other_local_student");
        await dialog.getByLabel("密码", { exact: true }).fill("secure-password-123");
        await dialog.getByRole("button", { name: "注册并登录" }).click();
        await dialog.getByText("当前：other_local_student", { exact: false }).waitFor();
        assert.equal(await dialog.getByRole("button", { name: "导出本机数据备份" }).count(), 0, "另一个账号不能显示旧账号的待处理备份");
        await dialog.getByRole("button", { name: scenario.name, exact: true }).click();
        await page.getByRole("button", { name: "账号与学习空间" }).click();
        const original = page.getByRole("dialog", { name: "账号与学习空间" });
        await original.getByText(/1 项本机修改因此无法继续同步/).waitFor();
        const [secondDownload] = await Promise.all([
          page.waitForEvent("download"),
          original.getByRole("button", { name: "导出本机数据备份" }).click(),
        ]);
        const secondBackup = JSON.parse(await readFile(await secondDownload.path(), "utf8"));
        assert.equal(secondBackup.tasks[0].title, scenario.title, "切换账号后仍须导出原账号自己的本机内容");
      }
      await page.waitForTimeout(5500);
      assert.equal(attempts, 1, "阻塞的旧请求不能自动重发或换代次重放");
    } finally { await context.close(); }
  }
  const cursorContext = await browser.newContext();
  const cursorPage = await cursorContext.newPage();
  try {
    await register(cursorPage, "cursor_student");
    await createTask(cursorPage, "同步过的任务");
    await cursorPage.waitForFunction(async () => {
      const open = indexedDB.open("studysteady-local");
      const db = await new Promise((done) => { open.onsuccess = () => done(open.result); });
      const tx = db.transaction("spaces", "readonly"), request = tx.objectStore("spaces").getAll();
      return await new Promise((done) => { request.onsuccess = () => done(request.result.some((space) => space.account?.username === "cursor_student" && !space.queue.length && space.data.tasks.length)); });
    }, null, { timeout: 20000 });
    let rejected = false, snapshots = 0;
    await cursorPage.route("**/api/v1/sync/changes?**", async (route) => {
      if (rejected) return route.continue();
      rejected = true;
      await route.fulfill({ status: 410, contentType: "application/problem+json", body: JSON.stringify({ code: "SYNC_CURSOR_EXPIRED", detail: "同步游标已过期" }) });
    });
    await cursorPage.route("**/api/v1/sync/snapshot", async (route) => { snapshots += 1; await route.continue(); });
    await cursorPage.waitForFunction(() => document.visibilityState === "visible");
    await cursorPage.waitForTimeout(6500);
    assert.equal(rejected, true);
    assert.equal(snapshots, 1, "游标过期且没有待上传修改时应重新读取快照");
    await cursorPage.getByText("同步过的任务", { exact: true }).waitFor();
  } finally { await cursorContext.close(); }
  console.log("PASS 重置旧队列与过期操作响应保留本机修改并停止重放");
} finally {
  await browser.close();
  await new Promise((done) => server.close(done));
  backend.close();
}

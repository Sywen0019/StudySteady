import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import express from "express";
import { resolve } from "node:path";
import { listenForHttp } from "./listen.mjs";

// Isolated browser profile and ephemeral HTTP port; requires an existing production build.
const app = express();
app.use(express.static(resolve("dist")));
app.use((req, res) => res.sendFile(resolve("dist/index.html")));
const server = await listenForHttp(app);
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext();
try {
  let page = await context.newPage();
  await page.goto(`${origin}/projects`, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "新建任务", exact: true }).first().click();
  const dialog = page.getByRole("dialog", { name: "添加学习任务" });
  await dialog.getByLabel("任务名称").fill("离线重开验证");
  await dialog.getByRole("button", { name: "创建任务", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await page.close();
  await context.setOffline(true);
  page = await context.newPage();
  await page.goto(`${origin}/projects`, { waitUntil: "domcontentloaded" });
  assert.equal(await page.getByText("离线重开验证", { exact: true }).count(), 1);
  await page.getByRole("button", { name: "新建任务", exact: true }).first().click();
  const offlineDialog = page.getByRole("dialog", { name: "添加学习任务" });
  await offlineDialog.getByLabel("任务名称").fill("断网创建验证");
  await offlineDialog.getByRole("button", { name: "创建任务", exact: true }).click();
  await offlineDialog.waitFor({ state: "hidden" });
  await page.reload({ waitUntil: "domcontentloaded" });
  assert.equal(await page.getByText("断网创建验证", { exact: true }).count(), 1);
  await page.goto(`${origin}/analytics`, { waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "学习统计", exact: true }).waitFor();
  console.log("PASS 离线重开、编辑、刷新及未访问路由");
} finally {
  await context.close();
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}

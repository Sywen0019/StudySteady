import { chromium, expect } from "@playwright/test";
import { startBackend } from "./backend-fixture.mjs";

// Isolated browser profile and ephemeral HTTP port; requires an existing production build.
const backend = await startBackend();
const origin = backend.origin;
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
  await expect(page.getByText("离线重开验证", { exact: true })).toHaveCount(1);
  await page.getByRole("button", { name: "新建任务", exact: true }).first().click();
  const offlineDialog = page.getByRole("dialog", { name: "添加学习任务" });
  await offlineDialog.getByLabel("任务名称").fill("断网创建验证");
  await offlineDialog.getByRole("button", { name: "创建任务", exact: true }).click();
  await offlineDialog.waitFor({ state: "hidden" });
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByText("断网创建验证", { exact: true })).toHaveCount(1);
  await page.goto(`${origin}/analytics`, { waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "学习统计", exact: true }).waitFor();
  console.log("PASS 离线重开、编辑、刷新及未访问路由");
} finally {
  await context.close();
  await browser.close();
  await backend.close();
}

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
const context = await browser.newContext();

try {
  const page = await context.newPage();
  await page.goto(`${origin}/projects`);
  await page.getByRole("button", { name: "新建任务", exact: true }).first().click();
  const editor = page.getByRole("dialog", { name: "添加学习任务" });
  await editor.getByLabel("任务名称").fill("原有任务");
  await editor.getByRole("button", { name: "创建任务", exact: true }).click();
  await editor.waitFor({ state: "hidden" });
  await page.goto(`${origin}/settings`);
  const backup = {
    version: 1, projects: [], sessions: [],
    tasks: [{ id: "imported-task", title: "导入任务", description: "", projectId: "", dueDate: "", priority: "medium", status: "todo", estimatedMinutes: 30, createdAt: "2026-11-01T00:00:00.000Z", completedAt: null }],
    settings: { name: "同学", dailyGoal: 120, focusMinutes: 25, theme: "light" },
  };
  await page.locator('input[type="file"]').setInputFiles({ name: "backup.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(backup)) });
  const preview = page.getByRole("dialog", { name: "预览导入数据" });
  await preview.getByText("导入任务", { exact: true }).waitFor();
  await preview.getByRole("button", { name: "确认追加导入" }).click();
  await preview.waitFor({ state: "hidden" });
  await page.goto(`${origin}/projects`);
  await page.getByText("原有任务", { exact: true }).waitFor();
  await page.getByText("导入任务", { exact: true }).waitFor();
  console.log("PASS 游客导入追加合并并保留原有任务");
} finally {
  await context.close();
  await browser.close();
  await new Promise((done) => server.close(done));
  backend.close();
}
